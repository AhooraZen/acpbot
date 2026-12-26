import { randomBytes } from "node:crypto";
import type { Api, Context } from "grammy";
import type { AcpClient } from "../acp/client";
import type { AcpPermissionOption, AcpPermissionRequest } from "../acp/types";
import { escapeHtml } from "../telegram/utils/formatter/sanitizer";
import { editRichMessage, sendRichMessage } from "../telegram/utils/rich-dispatch";
import { redactSensitiveSecrets } from "../utils/secret-redactor";

export const BYPASS_MODE_ID = "bypass";

interface SessionTarget {
	readonly chatId: number;
	readonly threadId?: number;
	readonly userId?: number;
	readonly autoApprove?: boolean;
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
export const PERMISSION_DELETE_DELAY_MS = 5_000;

function isDenyOption(opt: AcpPermissionOption): boolean {
	const kind = (opt.kind ?? opt.optionId).toLowerCase();
	return kind.includes("reject") || kind.includes("deny") || kind.includes("cancel");
}

function buttonStyleForOption(opt: AcpPermissionOption): "primary" | "success" | "danger" | undefined {
	const kind = (opt.kind ?? opt.optionId).toLowerCase();
	if (isDenyOption(opt)) return "danger";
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

function pickAutoApproveOption(options: readonly AcpPermissionOption[]): AcpPermissionOption | undefined {
	if (options.length === 0) return undefined;
	const always = options.find((o) => {
		const k = (o.kind ?? o.optionId).toLowerCase();
		return !isDenyOption(o) && k.includes("always");
	});
	if (always) return always;
	const once = options.find((o) => {
		const k = (o.kind ?? o.optionId).toLowerCase();
		return !isDenyOption(o) && (k.includes("allow") || k.includes("once"));
	});
	if (once) return once;
	return options.find((o) => !isDenyOption(o)) ?? options[0];
}

/** Routes ACP `session/request_permission` prompts to Telegram inline keyboards. */
export class PermissionBroker {
	private readonly acp: AcpClient;
	private readonly api: Api;
	private readonly allowedUserIds: ReadonlySet<number>;
	private readonly sessionTargets = new Map<string, SessionTarget>();
	private readonly autoApproveSessions = new Set<string>();
	private readonly sessionEpoch = new Map<string, number>();
	private readonly pending = new Map<string, PendingPermission>();
	private readonly deleteDelayMs: number;

	constructor(
		acp: AcpClient,
		api: Api,
		allowedUserIds: ReadonlySet<number>,
		deleteDelayMs = PERMISSION_DELETE_DELAY_MS,
	) {
		this.acp = acp;
		this.api = api;
		this.allowedUserIds = allowedUserIds;
		this.deleteDelayMs = deleteDelayMs;
	}

	private scheduleDelete(chatId: number, messageId: number): void {
		const timer = setTimeout(() => {
			void this.api.deleteMessage(chatId, messageId).catch(() => {});
		}, this.deleteDelayMs);
		timer.unref?.();
	}

	bindSession(sessionId: string, target: SessionTarget): void {
		this.sessionTargets.set(sessionId, target);
		if (target.autoApprove !== undefined) {
			this.setAutoApprove(sessionId, target.autoApprove);
		}
	}

	setAutoApprove(sessionId: string, enabled: boolean): void {
		if (enabled) {
			this.autoApproveSessions.add(sessionId);
		} else {
			this.autoApproveSessions.delete(sessionId);
		}
	}

	unbindSession(sessionId: string): void {
		this.sessionEpoch.set(sessionId, (this.sessionEpoch.get(sessionId) ?? 0) + 1);
		this.sessionTargets.delete(sessionId);
		this.autoApproveSessions.delete(sessionId);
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
		if (this.autoApproveSessions.has(req.sessionId)) {
			const chosen = pickAutoApproveOption(req.options);
			if (chosen) {
				this.acp.respondPermission(req.rpcId, {
					outcome: "selected",
					optionId: chosen.optionId,
				});
			} else {
				this.acp.respondPermission(req.rpcId, { outcome: "cancelled" });
			}
			return;
		}

		const token = randomBytes(5).toString("hex");
		const toolTitle = redactSensitiveSecrets(
			req.toolCall?.title || req.toolCall?.name || req.toolCall?.kind || "Tool execution",
		)
			.replace(/\|/g, "\\|")
			.replace(/[\r\n]+/g, " ")
			.trim();
		const kindTag = (req.toolCall?.kind || "tool").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ").trim();
		const argsPreview = formatArgsPreview(req.toolCall?.rawInput ?? req.toolCall?.args);
		const expiresUnix = Math.floor((Date.now() + PERMISSION_TTL_MS) / 1000);

		const argsBlock = !argsPreview
			? ""
			: argsPreview.length > 400 || argsPreview.split("\n").length > 8
				? `<details><summary>Tool arguments</summary>\n\n\`\`\`json\n${argsPreview}\n\`\`\`\n\n</details>`
				: `\`\`\`json\n${argsPreview}\n\`\`\``;

		const summaryMarkdown = [
			"### ⚠\uFE0E Permission Required",
			"",
			"| Field | Value |",
			"|:------|:------|",
			`| **Tool** | **${toolTitle}** |`,
			`| **Kind** | \`${kindTag}\` |`,
			`| **Expires** | <tg-time unix="${expiresUnix}" format="r">in 5m</tg-time> |`,
			...(argsBlock ? ["", argsBlock] : []),
		].join("\n");

		const rows: string[] = [];
		let currentRow: string[] = [];
		let usedPrimary = false;
		for (let i = 0; i < req.options.length; i++) {
			const opt = req.options[i];
			if (!opt) continue;
			let style = buttonStyleForOption(opt);
			if (style === "primary") {
				if (usedPrimary) {
					style = undefined;
				} else {
					usedPrimary = true;
				}
			}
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

		const promptMarkdown = [
			summaryMarkdown,
			"",
			"<footer>Tap an action below · expires in ==5 min==</footer>",
			"",
			rows.join("\n"),
		].join("\n");

		const epoch = this.sessionEpoch.get(req.sessionId) ?? 0;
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

		if (
			(this.sessionEpoch.get(req.sessionId) ?? 0) !== epoch ||
			!this.sessionTargets.has(req.sessionId)
		) {
			this.acp.respondPermission(req.rpcId, { outcome: "cancelled" });
			if (sentMsgId) {
				void this.api.deleteMessage(target.chatId, sentMsgId).catch(() => {});
			}
			return;
		}

		const timer = setTimeout(() => {
			void this.expirePermission(token);
		}, PERMISSION_TTL_MS);
		timer.unref?.();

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

		const decisionMark = isDenyOption(chosen) ? "✗" : "✓";
		const ack = ctx.answerCallbackQuery({ text: `${decisionMark} ${chosen.name}` }).catch(() => {});
		if (entry.messageId) {
			const updated = `${entry.summaryMarkdown}\n\n<footer>${decisionMark} Decision: ==${chosen.name}== · deleting in ${Math.round(this.deleteDelayMs / 1000)}s</footer>`;
			await Promise.all([
				ack,
				editRichMessage(this.api, entry.target.chatId, entry.messageId, updated, {
					threadId: entry.target.threadId,
					noCollapse: true,
					other: { reply_markup: { inline_keyboard: [] } },
				}).catch(() => {}),
			]);
			this.scheduleDelete(entry.target.chatId, entry.messageId);
		} else {
			await ack;
		}
		return true;
	}

	cancelForSession(sessionId: string): void {
		this.sessionEpoch.set(sessionId, (this.sessionEpoch.get(sessionId) ?? 0) + 1);
		for (const [token, entry] of this.pending.entries()) {
			if (entry.req.sessionId !== sessionId) continue;
			clearTimeout(entry.timer);
			this.pending.delete(token);
			this.acp.respondPermission(entry.req.rpcId, { outcome: "cancelled" });
			if (entry.messageId) {
				const updated = `${entry.summaryMarkdown}\n\n<footer>✗ Decision: ==Cancelled== · deleting in ${Math.round(this.deleteDelayMs / 1000)}s</footer>`;
				void editRichMessage(this.api, entry.target.chatId, entry.messageId, updated, {
					threadId: entry.target.threadId,
					noCollapse: true,
					other: { reply_markup: { inline_keyboard: [] } },
				}).catch(() => {});
				this.scheduleDelete(entry.target.chatId, entry.messageId);
			}
		}
	}

	private async expirePermission(token: string): Promise<void> {
		const entry = this.pending.get(token);
		if (!entry) return;
		this.pending.delete(token);
		this.acp.respondPermission(entry.req.rpcId, { outcome: "cancelled" });
		if (entry.messageId) {
			const updated = `${entry.summaryMarkdown}\n\n<footer>⚠\uFE0E Decision: ==Timed out (cancelled)== · deleting in ${Math.round(this.deleteDelayMs / 1000)}s</footer>`;
			await editRichMessage(this.api, entry.target.chatId, entry.messageId, updated, {
				threadId: entry.target.threadId,
				noCollapse: true,
				other: { reply_markup: { inline_keyboard: [] } },
			}).catch(() => {});
			this.scheduleDelete(entry.target.chatId, entry.messageId);
		}
	}
}
