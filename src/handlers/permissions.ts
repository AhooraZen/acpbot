import { randomBytes } from "node:crypto";
import type { Api, Context } from "grammy";
import type { AcpClient } from "../acp/client";
import type { AcpPermissionOption, AcpPermissionRequest } from "../acp/types";
import { escapeHtml } from "../telegram/utils/formatter/sanitizer";
import { editRichMessage, sendRichMessage } from "../telegram/utils/rich-dispatch";
import { redactSensitiveSecrets } from "../utils/secret-redactor";

interface SessionTarget {
	readonly chatId: number;
	readonly threadId?: number;
	readonly userId?: number;
}

interface PendingPermission {
	readonly token: string;
	readonly req: AcpPermissionRequest;
	readonly target: SessionTarget;
	readonly messageId?: number;
	readonly summaryMarkdown: string;
	readonly timer: ReturnType<typeof setTimeout>;
}

const PERMISSION_TTL_MS = 5 * 60_000;

function buttonStyleForOption(opt: AcpPermissionOption): "primary" | "success" | "danger" | undefined {
	const kind = (opt.kind ?? opt.optionId).toLowerCase();
	if (kind.includes("reject") || kind.includes("deny") || kind.includes("cancel")) return "danger";
	if (kind.includes("always")) return "success";
	if (kind.includes("allow") || kind.includes("once")) return "primary";
	return undefined;
}

function formatArgsPreview(raw: unknown): string {
	if (raw === undefined || raw === null) return "";
	let text: string;
	if (typeof raw === "string") {
		text = raw;
	} else {
		try {
			text = JSON.stringify(raw, null, 2);
		} catch {
			text = String(raw);
		}
	}
	const redacted = redactSensitiveSecrets(text).trim();
	if (!redacted) return "";
	return redacted.length > 900 ? `${redacted.slice(0, 900)}\n…` : redacted;
}

/** Routes ACP `session/request_permission` prompts to Telegram inline keyboards. */
export class PermissionBroker {
	private readonly acp: AcpClient;
	private readonly api: Api;
	private readonly allowedUserIds: ReadonlySet<number>;
	private readonly sessionTargets = new Map<string, SessionTarget>();
	private readonly pending = new Map<string, PendingPermission>();

	constructor(acp: AcpClient, api: Api, allowedUserIds: ReadonlySet<number>) {
		this.acp = acp;
		this.api = api;
		this.allowedUserIds = allowedUserIds;
	}

	bindSession(sessionId: string, target: SessionTarget): void {
		this.sessionTargets.set(sessionId, target);
	}

	unbindSession(sessionId: string): void {
		this.sessionTargets.delete(sessionId);
	}

	async handleRequest(req: AcpPermissionRequest): Promise<void> {
		const target = this.sessionTargets.get(req.sessionId);
		if (!target) {
			this.acp.respondPermission(req.rpcId, { outcome: "cancelled" });
			return;
		}
		if (req.options.length === 0) {
			this.acp.respondPermission(req.rpcId, { outcome: "cancelled" });
			return;
		}

		const token = randomBytes(5).toString("hex");
		const toolTitle = redactSensitiveSecrets(
			req.toolCall?.title || req.toolCall?.name || req.toolCall?.kind || "Tool execution",
		).replace(/\|/g, "\\|");
		const kindTag = (req.toolCall?.kind || "tool").replace(/\|/g, "\\|");
		const argsPreview = formatArgsPreview(req.toolCall?.rawInput ?? req.toolCall?.args);

		const summaryMarkdown = [
			`### Permission Required`,
			"",
			`| Tool | Kind |`,
			`|:-----|:-----|`,
			`| **${toolTitle}** | \`${kindTag}\` |`,
			argsPreview ? `\n\`\`\`json\n${argsPreview}\n\`\`\`` : "",
		]
			.filter(Boolean)
			.join("\n");

		const rows: string[] = [];
		let currentRow: string[] = [];
		for (let i = 0; i < req.options.length; i++) {
			const opt = req.options[i];
			if (!opt) continue;
			const style = buttonStyleForOption(opt);
			const styleAttr = style ? ` style="${style}"` : "";
			currentRow.push(
				`<tg-button type="callback_data"${styleAttr} data="perm:${token}:${i}">${escapeHtml(opt.name)}</tg-button>`,
			);
			if (currentRow.length >= 2) {
				rows.push(`<tg-button-row>${currentRow.join("")}</tg-button-row>`);
				currentRow = [];
			}
		}
		if (currentRow.length > 0) {
			rows.push(`<tg-button-row>${currentRow.join("")}</tg-button-row>`);
		}

		const promptMarkdown = `${summaryMarkdown}\n\n${rows.join("\n")}`;

		let sentMsgId: number | undefined;
		try {
			const sent = await sendRichMessage(this.api, target.chatId, promptMarkdown, {
				threadId: target.threadId,
				noCollapse: true,
			});
			sentMsgId = sent?.message_id;
		} catch (err) {
			console.error("[permissions] failed to send permission prompt:", err);
			this.acp.respondPermission(req.rpcId, { outcome: "cancelled" });
			return;
		}

		const timer = setTimeout(() => {
			void this.expirePermission(token);
		}, PERMISSION_TTL_MS);

		this.pending.set(token, {
			token,
			req,
			target,
			messageId: sentMsgId,
			summaryMarkdown,
			timer,
		});
	}

	async handleCallback(ctx: Context): Promise<boolean> {
		const data = ctx.callbackQuery?.data;
		if (!data || !data.startsWith("perm:")) return false;

		const callerId = ctx.from?.id;
		if (!callerId || !this.allowedUserIds.has(callerId)) {
			await ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => {});
			return true;
		}

		const parts = data.split(":");
		const token = parts[1];
		const idxRaw = parts[2];
		if (!token || idxRaw === undefined) {
			await ctx.answerCallbackQuery({ text: "Invalid permission token" }).catch(() => {});
			return true;
		}
		const entry = this.pending.get(token);
		if (!entry) {
			await ctx.answerCallbackQuery({ text: "Permission request expired" }).catch(() => {});
			return true;
		}
		if (ctx.chat && ctx.chat.id !== entry.target.chatId) {
			await ctx.answerCallbackQuery({ text: "Chat mismatch", show_alert: true }).catch(() => {});
			return true;
		}

		const idx = Number.parseInt(idxRaw, 10);
		const chosen = Number.isInteger(idx) ? entry.req.options[idx] : undefined;
		if (!chosen) {
			await ctx.answerCallbackQuery({ text: "Unknown option" }).catch(() => {});
			return true;
		}

		clearTimeout(entry.timer);
		this.pending.delete(token);
		this.acp.respondPermission(entry.req.rpcId, {
			outcome: "selected",
			optionId: chosen.optionId,
		});

		await ctx.answerCallbackQuery({ text: chosen.name }).catch(() => {});
		if (entry.messageId) {
			const updated = `${entry.summaryMarkdown}\n\n<footer>Decision: ${escapeHtml(chosen.name)}</footer>`;
			await editRichMessage(this.api, entry.target.chatId, entry.messageId, updated, {
				threadId: entry.target.threadId,
				noCollapse: true,
				other: { reply_markup: { inline_keyboard: [] } },
			}).catch(() => {});
		}
		return true;
	}

	cancelForSession(sessionId: string): void {
		for (const [token, entry] of this.pending.entries()) {
			if (entry.req.sessionId !== sessionId) continue;
			clearTimeout(entry.timer);
			this.pending.delete(token);
			this.acp.respondPermission(entry.req.rpcId, { outcome: "cancelled" });
			if (entry.messageId) {
				const updated = `${entry.summaryMarkdown}\n\n<footer>Decision: Cancelled</footer>`;
				void editRichMessage(this.api, entry.target.chatId, entry.messageId, updated, {
					threadId: entry.target.threadId,
					noCollapse: true,
					other: { reply_markup: { inline_keyboard: [] } },
				}).catch(() => {});
			}
		}
	}

	private async expirePermission(token: string): Promise<void> {
		const entry = this.pending.get(token);
		if (!entry) return;
		this.pending.delete(token);
		this.acp.respondPermission(entry.req.rpcId, { outcome: "cancelled" });
		if (entry.messageId) {
			const updated = `${entry.summaryMarkdown}\n\n<footer>Decision: Timed out (cancelled)</footer>`;
			await editRichMessage(this.api, entry.target.chatId, entry.messageId, updated, {
				threadId: entry.target.threadId,
				noCollapse: true,
				other: { reply_markup: { inline_keyboard: [] } },
			}).catch(() => {});
		}
	}
}
