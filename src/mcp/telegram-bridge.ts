import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Server } from "bun";
import { type Api, InputFile } from "grammy";
import { z } from "zod";
import type { AcpHttpMcpServer } from "../acp/types";
import { fetchAgyUsage } from "../acp/usage";
import {
	resolveFileOnDiskAsync,
	sendLocalFileToTelegram,
	sendMediaGroupToTelegram,
} from "../telegram/utils/send-file";
import { sendRichMessage } from "../telegram/utils/rich-dispatch";
import type { ExtractedInlineMedia } from "../telegram/utils/rich-media";
import { isThreadRelatedError } from "../telegram/utils/typing";
import { cleanErrorMessage, redactSensitiveSecrets } from "../utils/secret-redactor";

export interface TelegramBridgeTarget {
	readonly chatId: number;
	readonly threadId?: number;
	readonly cwd: string;
	readonly additionalDirs?: readonly string[];
	readonly replyMsgId?: number;
}

const RICH_MEDIA_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RICH_MEDIA_REF_RE = /tg:\/\/(photo|video|audio)\?id=([A-Za-z0-9_-]+)/g;
const RICH_MEDIA_SCHEME_ACCEPTS: Record<"photo" | "video" | "audio", ReadonlySet<string>> = {
	photo: new Set(["photo"]),
	video: new Set(["video", "animation"]),
	audio: new Set(["audio", "voice_note"]),
};
const TELEGRAM_FILE_ID_RE = /^[A-Za-z0-9_-]{20,}$/;
const HTTP_URL_RE = /^https?:\/\//i;
const MD_FENCE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const MD_INLINE_CODE_RE = /`[^`\r\n]+`/g;
const HTML_CODE_RE = /<(?:pre|code)(?:\s[^>]*)?>[\s\S]*?<\/(?:pre|code)>/gi;
const HTML_THINKING_TAG_RE = /<tg-thinking[\s/>]/i;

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
				spoiler: z.boolean().optional(),
			}),
		)
		.min(2)
		.max(10),
});

const RichMediaBindingSchema = z.object({
	id: z.string().regex(RICH_MEDIA_ID_RE, "Media id must be 1-64 chars of [A-Za-z0-9_-]"),
	media: z
		.object({
			type: z.enum(["photo", "video", "animation", "audio", "voice_note"]),
			media: z.string().min(1),
			duration: z.number().nonnegative().optional(),
			width: z.number().positive().optional(),
			height: z.number().positive().optional(),
			performer: z.string().optional(),
			title: z.string().optional(),
			has_spoiler: z.boolean().optional(),
			supports_streaming: z.boolean().optional(),
			thumbnail: z.string().optional(),
		})
		.passthrough(),
});

type RichMediaBindingInput = z.infer<typeof RichMediaBindingSchema>;

const SendRichMessageArgsSchema = z
	.object({
		markdown: z.string().min(1).optional(),
		html: z.string().min(1).optional(),
		blocks: z.array(z.record(z.string(), z.unknown())).min(1).optional(),
		is_rtl: z.boolean().optional(),
		skip_entity_detection: z.boolean().optional(),
		no_collapse: z.boolean().optional(),
		media: z.array(RichMediaBindingSchema).max(50).optional(),
	})
	.refine(
		(v) => [v.markdown, v.html, v.blocks].filter((x) => x !== undefined).length === 1,
		{ message: "Provide exactly one of markdown, html, or blocks" },
	)
	.refine(
		(v) => !(v.blocks !== undefined && v.media !== undefined && v.media.length > 0),
		{ message: "media bindings are only valid with markdown or html, not blocks" },
	);

const JsonRpcReqSchema = z.object({
	jsonrpc: z.string().optional(),
	id: z.union([z.number(), z.string(), z.null()]).optional(),
	method: z.string(),
	params: z.unknown().optional(),
});

const ToolCallParamsSchema = z.object({
	name: z.string(),
	arguments: z.unknown().optional(),
});

function isLoopbackHostHeader(hostHeader: string | null): boolean {
	if (!hostHeader) return true;
	const host = hostHeader.trim().toLowerCase();
	if (!host) return true;
	// Strip optional :port for IPv4/hostname and [::1]:port for IPv6
	if (host.startsWith("[")) {
		const endBracket = host.indexOf("]");
		if (endBracket === -1) return false;
		const ipv6 = host.slice(1, endBracket);
		return ipv6 === "::1";
	}
	const hostname = host.includes(":") ? host.slice(0, host.indexOf(":")) : host;
	return hostname === "127.0.0.1" || hostname === "localhost";
}

function tokensEqualConstantTime(provided: string, expected: string): boolean {
	const a = Buffer.from(provided, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

function redactStringsDeep(value: unknown, depth = 0): unknown {
	if (depth > 16) return value;
	if (typeof value === "string") return redactSensitiveSecrets(value);
	if (Array.isArray(value)) return value.map((item) => redactStringsDeep(item, depth + 1));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = redactStringsDeep(v, depth + 1);
		}
		return out;
	}
	return value;
}

function hasThinkingBlock(blocks: readonly Record<string, unknown>[], depth = 0): boolean {
	if (depth > 16) return false;
	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i];
		if (!block) continue;
		if (block.type === "thinking") return true;
		if (Array.isArray(block.blocks)) {
			const nested = block.blocks.filter(
				(x): x is Record<string, unknown> => typeof x === "object" && x !== null,
			);
			if (hasThinkingBlock(nested, depth + 1)) return true;
		}
	}
	return false;
}

function stripCodeForRefScan(markup: string, isHtml: boolean): string {
	if (isHtml) {
		return markup.includes("<") ? markup.replace(HTML_CODE_RE, "") : markup;
	}
	if (!markup.includes("`") && !markup.includes("~")) return markup;
	return markup.replace(MD_FENCE_RE, "").replace(MD_INLINE_CODE_RE, "");
}

/**
 * Bot API 10.4 preflight validation for InputRichMessage.media bindings:
 * 1) unique 1-64 char IDs
 * 2) every tg://(photo|video|audio)?id=X in markup has a binding
 * 3) every binding is referenced by the markup
 * 4) reference scheme matches bound InputMedia* type
 * 5) local file paths exist and fit upload limits (wrapped as InputFile for multipart upload)
 */
async function validateAndResolveRichMediaBindings(
	markup: string,
	isHtml: boolean,
	media: readonly RichMediaBindingInput[] | undefined,
	cwd: string,
	apiRoot: string,
): Promise<ExtractedInlineMedia[]> {
	const hasBindings = Boolean(media && media.length > 0);
	const hasTgRef = markup.includes("tg://");
	if (!hasBindings && !hasTgRef) return [];

	const bound = new Map<string, RichMediaBindingInput>();
	if (media) {
		for (const item of media) {
			if (bound.has(item.id)) {
				throw new Error(`Duplicate media binding id: ${item.id}`);
			}
			bound.set(item.id, item);
		}
	}

	const scanTarget = stripCodeForRefScan(markup, isHtml);
	const refs: Array<{ scheme: "photo" | "video" | "audio"; id: string }> = [];
	const referencedIds = new Set<string>();
	RICH_MEDIA_REF_RE.lastIndex = 0;
	for (let m = RICH_MEDIA_REF_RE.exec(scanTarget); m !== null; m = RICH_MEDIA_REF_RE.exec(scanTarget)) {
		const scheme = m[1] as "photo" | "video" | "audio";
		const id = m[2]!;
		refs.push({ scheme, id });
		referencedIds.add(id);
	}

	if (refs.length === 0 && !hasBindings) return [];

	const missing = [...referencedIds].filter((id) => !bound.has(id)).sort();
	if (missing.length > 0) {
		throw new Error(`Missing media bindings: ${missing.join(", ")}`);
	}

	const unused = [...bound.keys()].filter((id) => !referencedIds.has(id)).sort();
	if (unused.length > 0) {
		throw new Error(`Unused media bindings: ${unused.join(", ")}`);
	}

	for (const { scheme, id } of refs) {
		const boundType = bound.get(id)!.media.type;
		if (!RICH_MEDIA_SCHEME_ACCEPTS[scheme].has(boundType)) {
			throw new Error(`${id}: tg://${scheme} cannot carry ${boundType}`);
		}
	}

	return Promise.all(
		(media ?? []).map(async (item): Promise<ExtractedInlineMedia> => {
			const rawMedia = item.media.media.trim();
			if (rawMedia.startsWith("attach://")) {
				throw new Error(
					`${item.id}: attach:// requires a multipart file part; pass a local file path, https:// URL, or Telegram file_id`,
				);
			}
			const isUrlOrFileId = HTTP_URL_RE.test(rawMedia) || TELEGRAM_FILE_ID_RE.test(rawMedia);
			const resolvedMedia: string | InputFile = isUrlOrFileId
				? rawMedia
				: new InputFile((await resolveFileOnDiskAsync(rawMedia, cwd, apiRoot)).fullPath);
			return {
				id: item.id,
				media: {
					...item.media,
					media: resolvedMedia,
				},
			};
		}),
	);
}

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
							spoiler: { type: "boolean" },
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
			"Send a standalone Telegram Bot API 10.5 Rich Message (markdown, html, or direct blocks JSON) to this chat. Supports flowing inline <p><tg-button> chips (RichTextButton), <tg-button-row align=\"left|center|right\">, style=\"link\" (callback_data only), type=\"disabled\", and <table bordered striped compact>.",
		inputSchema: {
			type: "object",
			properties: {
				markdown: {
					type: "string",
					description: "Rich Markdown (GFM + <details>, <aside>, <footer>, <tg-map>, <tg-collage>, <p><tg-button> flowing chips, <tg-button-row align=\"...\">, <table bordered striped compact>, $$math$$).",
				},
				html: {
					type: "string",
					description: "Rich HTML document (mutually exclusive with markdown/blocks).",
				},
				blocks: {
					type: "array",
					description: "Direct Bot API 10.5 InputRichBlock[] JSON array.",
					items: { type: "object" },
				},
				media: {
					type: "array",
					maxItems: 50,
					description:
						"Optional InputRichMessageMedia[] bindings for tg://photo|video|audio?id=X refs in markdown/html (file_id, https:// URL, or local file path).",
					items: {
						type: "object",
						properties: {
							id: { type: "string", description: "1-64 chars matching [A-Za-z0-9_-]." },
							media: {
								type: "object",
								properties: {
									type: {
										type: "string",
										enum: ["photo", "video", "animation", "audio", "voice_note"],
									},
									media: { type: "string" },
									duration: { type: "number" },
									width: { type: "number" },
									height: { type: "number" },
									performer: { type: "string" },
									title: { type: "string" },
									has_spoiler: { type: "boolean" },
									supports_streaming: { type: "boolean" },
								},
								required: ["type", "media"],
							},
						},
						required: ["id", "media"],
					},
				},
				is_rtl: {
					type: "boolean",
					description: "Render right-to-left (e.g. Persian/Arabic).",
				},
				skip_entity_detection: {
					type: "boolean",
					description: "Disable Telegram auto-detection of URLs/mentions/emails in rich_message.",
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
	{
		name: "telegram_set_group_trigger",
		description:
			"Persistently view, change, or reset the bot's group trigger word(s) in SQLite (survives restarts). Use whenever the user asks to change, check, or reset your trigger word in groups (e.g. 'change your trigger to nono' or 'تریگرت رو بکن نونو').",
		inputSchema: {
			type: "object",
			properties: {
				trigger: {
					type: "string",
					description:
						"Single new trigger word/phrase (e.g. 'نونو' or 'jarvis'). Pass 'reset' or 'default' to restore the default trigger.",
				},
				triggers: {
					type: "array",
					items: { type: "string" },
					maxItems: 5,
					description: "Optional list of trigger words/phrases (replaces current list).",
				},
				scope: {
					type: "string",
					enum: ["chat", "global"],
					description:
						"Scope: 'chat' (current group only) or 'global' (all groups without an override). Defaults to 'chat' in groups and 'global' in private chat.",
				},
				reset: {
					type: "boolean",
					description: "Set true to reset back to the default trigger.",
				},
				get_only: {
					type: "boolean",
					description: "Set true to read currently active trigger(s) without modifying them.",
				},
			},
		},
	},
] as const;

export interface GroupTriggerToolParams {
	readonly chatId: number;
	readonly triggers?: readonly string[];
	readonly scope?: "chat" | "global";
	readonly reset?: boolean;
	readonly getOnly?: boolean;
}

export interface GroupTriggerToolResult {
	readonly ok: boolean;
	readonly scope: "chat" | "global";
	readonly triggers: readonly string[];
	readonly isDefault: boolean;
}

export interface TelegramMcpBridgeOptions {
	readonly agyBin?: string;
	readonly proxyUrl?: string;
	readonly onSetGroupTrigger?: (params: GroupTriggerToolParams) => GroupTriggerToolResult;
}

/** Loopback HTTP MCP bridge so Antigravity ACP can send files directly to Telegram. */
export class TelegramMcpBridge {
	private readonly api: Api;
	private readonly apiRoot: string;
	private readonly agyBin: string;
	private readonly proxyUrl?: string;
	private readonly onSetGroupTrigger?: (params: GroupTriggerToolParams) => GroupTriggerToolResult;
	private readonly secret: string;
	private readonly targets = new Map<string, TelegramBridgeTarget>();
	private server: Server<undefined> | null = null;

	constructor(api: Api, apiRoot = "https://api.telegram.org", options?: TelegramMcpBridgeOptions) {
		this.api = api;
		this.apiRoot = apiRoot;
		this.agyBin = options?.agyBin ?? "agy";
		this.proxyUrl = options?.proxyUrl;
		this.onSetGroupTrigger = options?.onSetGroupTrigger;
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
		const replyMsgId =
			typeof target.replyMsgId === "number" && target.replyMsgId > 0
				? target.replyMsgId
				: undefined;
		this.targets.set(chatKey, { ...target, threadId, replyMsgId });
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
		if (req.headers.get("origin")) {
			return new Response("Forbidden", { status: 403 });
		}
		if (!isLoopbackHostHeader(req.headers.get("host"))) {
			return new Response("Forbidden", { status: 403 });
		}
		if (!url.pathname.startsWith("/mcp/")) {
			return new Response("Forbidden", { status: 403 });
		}
		const rest = url.pathname.slice("/mcp/".length);
		const slashIdx = rest.indexOf("/");
		if (slashIdx <= 0) {
			return new Response("Forbidden", { status: 403 });
		}
		const providedToken = rest.slice(0, slashIdx);
		if (!tokensEqualConstantTime(providedToken, this.secret)) {
			return new Response("Forbidden", { status: 403 });
		}
		const rawKey = rest.slice(slashIdx + 1);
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

		const parsedCall = ToolCallParamsSchema.safeParse(rawParams);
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
					const resolvedMedia = await validateAndResolveRichMediaBindings(
						args.markdown,
						false,
						args.media,
						target.cwd,
						this.apiRoot,
					);
					const replyOther =
						target.replyMsgId !== undefined
							? {
									reply_parameters: {
										message_id: target.replyMsgId,
										allow_sending_without_reply: true,
									},
								}
							: undefined;
					const sent = await sendRichMessage(this.api, target.chatId, args.markdown, {
						threadId: target.threadId,
						replyMsgId: target.replyMsgId,
						isFa: args.is_rtl,
						noCollapse: args.no_collapse ?? true,
						draftId: 0,
						media: resolvedMedia.length > 0 ? resolvedMedia : undefined,
						other: replyOther,
						allowedRoots: [target.cwd, ...(target.additionalDirs ?? [])],
						skipEntityDetection: args.skip_entity_detection,
					});
					return {
						content: [{ type: "text", text: JSON.stringify({ ok: true, messageId: sent?.message_id }) }],
					};
				}
				if (args.html && HTML_THINKING_TAG_RE.test(stripCodeForRefScan(args.html, true))) {
					throw new Error("<tg-thinking> is draft-only and cannot be sent via sendRichMessage");
				}
				if (args.blocks && hasThinkingBlock(args.blocks)) {
					throw new Error("RichBlockThinking (type: 'thinking') is draft-only and cannot be sent via sendRichMessage");
				}
				const resolvedMedia = args.html
					? await validateAndResolveRichMediaBindings(
							args.html,
							true,
							args.media,
							target.cwd,
							this.apiRoot,
						)
					: [];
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
				const normalizedHtml = args.html
					? redactSensitiveSecrets(args.html).replace(
							/<(aside|footer)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi,
							(_m, tag: string, attrs = "", inner: string) => {
								const nextInner = inner.replace(
									/==(?=\S)([^=\r\n]+?\S|[^\s=])==/g,
									"<mark>$1</mark>",
								);
								return `<${tag}${attrs}>${nextInner}</${tag}>`;
							},
						)
					: undefined;
				const sanitizedBlocks = args.blocks
					? (redactStringsDeep(args.blocks) as Record<string, unknown>[])
					: undefined;
				const richPayload: Record<string, unknown> = {
					...(normalizedHtml ? { html: normalizedHtml } : { blocks: sanitizedBlocks }),
					...(args.is_rtl ? { is_rtl: true } : {}),
					...(args.skip_entity_detection ? { skip_entity_detection: true } : {}),
					...(resolvedMedia.length > 0 ? { media: resolvedMedia } : {}),
				};
				const buildRequest = (threadId?: number): Record<string, unknown> => ({
					chat_id: target.chatId,
					...(threadId !== undefined && threadId > 0 ? { message_thread_id: threadId } : {}),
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
				let sent: { message_id?: number } | undefined;
				try {
					sent = await rawSend(buildRequest(target.threadId));
				} catch (err) {
					if (target.threadId !== undefined && isThreadRelatedError(err)) {
						sent = await rawSend(buildRequest(undefined));
					} else {
						throw err;
					}
				}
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
			if (name === "telegram_set_group_trigger") {
				if (!this.onSetGroupTrigger) {
					return {
						isError: true,
						content: [{ type: "text", text: "Error: group trigger updates are not configured" }],
					};
				}
				const args = z
					.object({
						trigger: z.string().optional(),
						triggers: z.array(z.string()).max(5).optional(),
						scope: z.enum(["chat", "global"]).optional(),
						reset: z.boolean().optional(),
						get_only: z.boolean().optional(),
					})
					.parse(rawArgs ?? {});
				const getOnly = Boolean(args.get_only);
				let reset = Boolean(args.reset);
				let triggers = args.triggers;
				if (!triggers && typeof args.trigger === "string") {
					const trimmed = args.trigger.trim();
					if (/^(reset|default)$/i.test(trimmed)) {
						reset = true;
					} else if (trimmed) {
						triggers = [trimmed];
					}
				}
				const result = this.onSetGroupTrigger({
					chatId: target.chatId,
					triggers,
					scope: args.scope,
					reset,
					getOnly,
				});
				return { content: [{ type: "text", text: JSON.stringify(result) }] };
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
