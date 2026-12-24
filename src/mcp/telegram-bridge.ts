import { randomBytes } from "node:crypto";
import type { Server } from "bun";
import type { Api } from "grammy";
import { z } from "zod";
import type { AcpHttpMcpServer } from "../acp/types";
import { fetchAgyUsage } from "../acp/usage";
import {
	sendLocalFileToTelegram,
	sendMediaGroupToTelegram,
} from "../telegram/utils/send-file";
import { sendRichMessage } from "../telegram/utils/rich-dispatch";
import { cleanErrorMessage } from "../utils/secret-redactor";

export interface TelegramBridgeTarget {
	readonly chatId: number;
	readonly threadId?: number;
	readonly cwd: string;
	readonly additionalDirs?: readonly string[];
	readonly replyMsgId?: number;
}

const SendFileArgsSchema = z.object({
	path: z.string().min(1),
	caption: z.string().optional(),
	kind: z.enum(["auto", "photo", "animation", "video", "voice", "audio", "document"]).optional(),
	file_name: z.string().optional(),
	spoiler: z.boolean().optional(),
});

const SendMediaGroupArgsSchema = z.object({
	files: z
		.array(
			z.object({
				path: z.string().min(1),
				caption: z.string().optional(),
				kind: z.enum(["auto", "photo", "video", "audio", "document"]).optional(),
			}),
		)
		.min(2)
		.max(10),
});

const SendRichMessageArgsSchema = z
	.object({
		markdown: z.string().min(1).optional(),
		html: z.string().min(1).optional(),
		blocks: z.array(z.record(z.string(), z.unknown())).min(1).optional(),
		is_rtl: z.boolean().optional(),
		no_collapse: z.boolean().optional(),
	})
	.refine(
		(v) => [v.markdown, v.html, v.blocks].filter((x) => x !== undefined).length === 1,
		{ message: "Provide exactly one of markdown, html, or blocks" },
	);

const JsonRpcReqSchema = z.object({
	jsonrpc: z.string().optional(),
	id: z.union([z.number(), z.string(), z.null()]).optional(),
	method: z.string(),
	params: z.unknown().optional(),
});

const TOOLS_LIST = [
	{
		name: "telegram_send_file",
		description:
			"Send a local file (photo, screenshot, PDF, document, audio, voice, video, archive) to the user's Telegram chat.",
		inputSchema: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: "Absolute path or path relative to the workspace cwd.",
				},
				caption: {
					type: "string",
					description: "Optional caption (up to 1024 chars).",
				},
				kind: {
					type: "string",
					enum: ["auto", "photo", "animation", "video", "voice", "audio", "document"],
					description: "Delivery type; defaults to 'auto' (inferred from extension & size).",
				},
				file_name: {
					type: "string",
					description: "Optional override filename shown in Telegram.",
				},
				spoiler: {
					type: "boolean",
					description: "Blur photo/video/animation behind spoiler.",
				},
			},
			required: ["path"],
		},
	},
	{
		name: "telegram_send_media_group",
		description: "Send 2 to 10 local files together as a Telegram album / media group.",
		inputSchema: {
			type: "object",
			properties: {
				files: {
					type: "array",
					minItems: 2,
					maxItems: 10,
					items: {
						type: "object",
						properties: {
							path: { type: "string" },
							caption: { type: "string" },
							kind: { type: "string", enum: ["auto", "photo", "video", "audio", "document"] },
						},
						required: ["path"],
					},
				},
			},
			required: ["files"],
		},
	},
	{
		name: "telegram_send_rich_message",
		description:
			"Send a standalone Telegram Bot API 10.4 Rich Message (markdown, html, or direct blocks JSON) to this chat.",
		inputSchema: {
			type: "object",
			properties: {
				markdown: {
					type: "string",
					description: "Rich Markdown (GFM + <details>, <aside>, <footer>, <tg-map>, <tg-collage>, <tg-button-row>, $$math$$).",
				},
				html: {
					type: "string",
					description: "Rich HTML document (mutually exclusive with markdown/blocks).",
				},
				blocks: {
					type: "array",
					description: "Direct Bot API 10.4 InputRichBlock[] JSON array.",
					items: { type: "object" },
				},
				is_rtl: {
					type: "boolean",
					description: "Render right-to-left (e.g. Persian/Arabic).",
				},
				no_collapse: {
					type: "boolean",
					description: "Disable automatic prose collapsing when sending markdown.",
				},
			},
		},
	},
	{
		name: "antigravity_get_usage",
		description:
			"Fetch the user's live Antigravity account quota usage limits (Gemini & Claude/GPT 5-hour and weekly remaining %, plus reset times).",
		inputSchema: {
			type: "object",
			properties: {},
		},
	},
] as const;

export interface TelegramMcpBridgeOptions {
	readonly agyBin?: string;
	readonly proxyUrl?: string;
}

/** Loopback HTTP MCP bridge so Antigravity ACP can send files directly to Telegram. */
export class TelegramMcpBridge {
	private readonly api: Api;
	private readonly apiRoot: string;
	private readonly agyBin: string;
	private readonly proxyUrl?: string;
	private readonly secret: string;
	private readonly targets = new Map<string, TelegramBridgeTarget>();
	private server: Server<undefined> | null = null;

	constructor(api: Api, apiRoot = "https://api.telegram.org", options?: TelegramMcpBridgeOptions) {
		this.api = api;
		this.apiRoot = apiRoot;
		this.agyBin = options?.agyBin ?? "agy";
		this.proxyUrl = options?.proxyUrl;
		this.secret = randomBytes(16).toString("hex");
	}

	start(): number {
		if (this.server?.port) return this.server.port;
		this.server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (req) => this.handleHttp(req),
		});
		return this.server.port ?? 0;
	}

	get port(): number {
		return this.start();
	}

	registerTarget(chatKey: string, target: TelegramBridgeTarget): void {
		const threadId =
			typeof target.threadId === "number" && target.threadId > 0
				? target.threadId
				: undefined;
		this.targets.set(chatKey, { ...target, threadId });
	}

	getServerSpec(chatKey: string): AcpHttpMcpServer {
		const port = this.start();
		return {
			type: "http",
			name: "telegram",
			url: `http://127.0.0.1:${port}/mcp/${this.secret}/${encodeURIComponent(chatKey)}`,
			headers: [],
		};
	}

	stop(): void {
		if (this.server) {
			this.server.stop(true);
			this.server = null;
		}
	}

	private async handleHttp(req: Request): Promise<Response> {
		const url = new URL(req.url);
		if (req.method !== "POST") {
			return new Response("Not Found", { status: 404 });
		}
		const prefix = `/mcp/${this.secret}/`;
		if (!url.pathname.startsWith(prefix)) {
			return new Response("Forbidden", { status: 403 });
		}
		const rawKey = url.pathname.slice(prefix.length);
		let chatKey: string;
		try {
			chatKey = decodeURIComponent(rawKey);
		} catch {
			return new Response("Invalid chat key encoding", { status: 400 });
		}
		if (!chatKey) {
			return new Response("Missing chat key", { status: 400 });
		}

		let bodyJson: unknown;
		try {
			bodyJson = await req.json();
		} catch {
			return Response.json({
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: "Parse error" },
			});
		}

		const parsed = JsonRpcReqSchema.safeParse(bodyJson);
		if (!parsed.success) {
			return Response.json({
				jsonrpc: "2.0",
				id: null,
				error: { code: -32600, message: "Invalid JSON-RPC request" },
			});
		}

		const { id = null, method, params } = parsed.data;
		if (method === "notifications/initialized") {
			return new Response(null, { status: 202 });
		}
		if (method === "server/discover") {
			return Response.json({ jsonrpc: "2.0", id, result: {} });
		}
		if (method === "initialize") {
			return Response.json({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: "2024-11-05",
					capabilities: { tools: {} },
					serverInfo: { name: "acpbot-telegram", version: "0.1.0" },
				},
			});
		}
		if (method === "tools/list") {
			return Response.json({
				jsonrpc: "2.0",
				id,
				result: { tools: TOOLS_LIST },
			});
		}
		if (method === "tools/call") {
			const result = await this.executeToolCall(chatKey, params);
			return Response.json({ jsonrpc: "2.0", id, result });
		}
		return Response.json({
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `Method not found: ${method}` },
		});
	}

	private async executeToolCall(
		chatKey: string,
		rawParams: unknown,
	): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
		const target = this.targets.get(chatKey);
		if (!target) {
			return {
				isError: true,
				content: [{ type: "text", text: `No active Telegram target for key ${chatKey}` }],
			};
		}

		const CallSchema = z.object({
			name: z.string(),
			arguments: z.unknown().optional(),
		});
		const parsedCall = CallSchema.safeParse(rawParams);
		if (!parsedCall.success) {
			return {
				isError: true,
				content: [{ type: "text", text: "Invalid tools/call parameters" }],
			};
		}

		const { name, arguments: rawArgs } = parsedCall.data;
		try {
			if (name === "telegram_send_file") {
				const args = SendFileArgsSchema.parse(rawArgs);
				const res = await sendLocalFileToTelegram(this.api, {
					chatId: target.chatId,
					threadId: target.threadId,
					replyMsgId: target.replyMsgId,
					cwd: target.cwd,
					path: args.path,
					caption: args.caption,
					kind: args.kind,
					fileName: args.file_name,
					spoiler: args.spoiler,
					apiRoot: this.apiRoot,
				});
				return { content: [{ type: "text", text: JSON.stringify(res) }] };
			}
			if (name === "telegram_send_media_group") {
				const args = SendMediaGroupArgsSchema.parse(rawArgs);
				const res = await sendMediaGroupToTelegram(this.api, {
					chatId: target.chatId,
					threadId: target.threadId,
					replyMsgId: target.replyMsgId,
					cwd: target.cwd,
					files: args.files,
					apiRoot: this.apiRoot,
				});
				return { content: [{ type: "text", text: JSON.stringify(res) }] };
			}
			if (name === "telegram_send_rich_message") {
				const args = SendRichMessageArgsSchema.parse(rawArgs);
				if (args.markdown) {
					const sent = await sendRichMessage(this.api, target.chatId, args.markdown, {
						threadId: target.threadId,
						replyMsgId: target.replyMsgId,
						isFa: args.is_rtl,
						noCollapse: args.no_collapse ?? true,
						allowedRoots: [target.cwd, ...(target.additionalDirs ?? [])],
					});
					return {
						content: [{ type: "text", text: JSON.stringify({ ok: true, messageId: sent?.message_id }) }],
					};
				}
				const rawSend = (
					this.api as unknown as {
						raw?: { sendRichMessage?: (p: Record<string, unknown>) => Promise<{ message_id?: number }> };
					}
				).raw?.sendRichMessage;
				if (typeof rawSend !== "function") {
					return {
						isError: true,
						content: [{ type: "text", text: "Bot API raw.sendRichMessage is unavailable" }],
					};
				}
				const richPayload: Record<string, unknown> = {
					...(args.html ? { html: args.html } : { blocks: args.blocks }),
					...(args.is_rtl ? { is_rtl: true } : {}),
				};
				const sent = await rawSend({
					chat_id: target.chatId,
					...(target.threadId !== undefined && target.threadId > 0
						? { message_thread_id: target.threadId }
						: {}),
					...(target.replyMsgId !== undefined
						? {
								reply_parameters: {
									message_id: target.replyMsgId,
									allow_sending_without_reply: true,
								},
							}
						: {}),
					rich_message: richPayload,
				});
				return {
					content: [{ type: "text", text: JSON.stringify({ ok: true, messageId: sent?.message_id }) }],
				};
			}
			if (name === "antigravity_get_usage") {
				const usage = await fetchAgyUsage({
					agyBin: this.agyBin,
					proxyUrl: this.proxyUrl,
				});
				return { content: [{ type: "text", text: JSON.stringify(usage) }] };
			}
			return {
				isError: true,
				content: [{ type: "text", text: `Unknown tool: ${name}` }],
			};
		} catch (err) {
			return {
				isError: true,
				content: [{ type: "text", text: `Error: ${cleanErrorMessage(err, 300)}` }],
			};
		}
	}
}
