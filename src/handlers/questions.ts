import { randomBytes } from "node:crypto";
import type { Api, Context } from "grammy";
import type { AcpSessionUpdate } from "../acp/types";
import { chatKey } from "../store";
import { escapeHtml } from "../telegram/utils/formatter/sanitizer";
import { editRichMessage, sendRichMessage } from "../telegram/utils/rich-dispatch";
import { setBounded } from "../utils/bounded-cache";

export interface AcpQuestionItem {
	readonly question: string;
	readonly options: readonly string[];
	readonly isMultiSelect: boolean;
}

interface PendingQuestionState {
	readonly token: string;
	readonly chatKey: string;
	readonly scopeKey: string;
	readonly chatId: number;
	readonly threadId?: number;
	readonly toolCallId?: string;
	readonly fingerprint: string;
	readonly isFa: boolean;
	readonly questions: readonly AcpQuestionItem[];
	readonly selections: Array<Set<number>>;
	readonly customAnswers: Array<string | undefined>;
	awaitingCustomIndex: number | null;
	currentIndex: number;
	messageId?: number;
	readonly timer: ReturnType<typeof setTimeout>;
}

const QUESTION_TTL_MS = 15 * 60_000;
const HANDLED_TOOL_CALL_TTL_MS = 60 * 60_000;
const MAX_HANDLED_PER_SCOPE = 200;
const MAX_HANDLED_SCOPES = 500;
const TERMINAL_ERROR_STATUSES = new Set([
	"failed",
	"error",
	"cancelled",
	"canceled",
	"rejected",
]);

function questionScopeKey(chatId: number, threadId?: number, sessionId?: string): string {
	const base = chatKey(chatId, threadId);
	return sessionId ? `${base}::${sessionId}` : base;
}

function buildQuestionFingerprint(questions: readonly AcpQuestionItem[]): string {
	return JSON.stringify(
		questions.map((q) => [
			q.question.trim().toLowerCase(),
			q.isMultiSelect ? 1 : 0,
			...q.options.map((opt) => opt.trim().toLowerCase()),
		]),
	);
}

function escapeCell(s: string): string {
	return s.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ").trim();
}

function clipButtonLabel(s: string, maxLen = 40): string {
	const clean = s.replace(/[\r\n]+/g, " ").trim();
	return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
	return v && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: undefined;
}

/** Extract `ask_question` tool arguments from an ACP `tool_call` / `tool_call_update`. */
export function extractQuestionsFromToolUpdate(
	update: Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
): AcpQuestionItem[] | null {
	const rec = update as Record<string, unknown>;
	const name = (update.name ?? "").trim().toLowerCase();
	if (name && name !== "ask_question") return null;
	const status = (update.status ?? "").trim().toLowerCase();
	if (status && TERMINAL_ERROR_STATUSES.has(status)) return null;

	const containers = [asRecord(rec.args), asRecord(rec.rawInput)].filter(
		(c): c is Record<string, unknown> => Boolean(c),
	);
	for (const container of containers) {
		const rawQuestions = container.questions;
		if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) continue;
		const parsed: AcpQuestionItem[] = [];
		for (const item of rawQuestions) {
			const qRec = asRecord(item);
			if (!qRec) continue;
			const question = typeof qRec.question === "string" ? qRec.question.trim() : "";
			const rawOpts = Array.isArray(qRec.options) ? qRec.options : [];
			const options = rawOpts
				.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
				.map((o) => o.trim());
			if (!question || options.length === 0) continue;
			const isMultiSelect =
				qRec.is_multi_select === true || qRec.isMultiSelect === true;
			parsed.push({ question, options, isMultiSelect });
		}
		if (parsed.length > 0) return parsed;
	}
	return null;
}

/**
 * Strip the redundant plain-text question & `- [1] Option` list emitted by `agy acp`
 * after `ask_question`, preserving any intro prose the model wrote before it.
 */
export function stripFallbackQuestionText(
	rawText: string,
	questions: readonly AcpQuestionItem[],
): string {
	if (!rawText.trim() || questions.length === 0) return rawText.trim();
	const lines = rawText.split(/\r?\n/);
	const questionTexts = new Set(questions.map((q) => q.question.trim().toLowerCase()));
	const optionTexts = new Set(
		questions.flatMap((q) => q.options.map((o) => o.trim().toLowerCase())),
	);

	const kept: string[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		const lower = trimmed.toLowerCase();
		if (questionTexts.has(lower)) continue;
		const optMatch = trimmed.match(/^[-*]\s+\[\d+\]\s+(.+)$/);
		if (optMatch && optionTexts.has((optMatch[1] ?? "").trim().toLowerCase())) {
			continue;
		}
		kept.push(line);
	}
	return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function formatQuestionAnswerParts(
	q: AcpQuestionItem,
	selected: ReadonlySet<number> | undefined,
	customAnswer: string | undefined,
): string[] {
	const chosen = [...(selected ?? [])]
		.sort((a, b) => a - b)
		.map((idx) => q.options[idx])
		.filter((o): o is string => Boolean(o));
	if (customAnswer?.trim()) {
		chosen.push(customAnswer.trim());
	}
	return chosen;
}

export function formatSubmittedAnswers(
	questions: readonly AcpQuestionItem[],
	selections: readonly ReadonlySet<number>[],
	customAnswers: readonly (string | undefined)[] = [],
): string {
	if (questions.length === 1) {
		const chosen = formatQuestionAnswerParts(questions[0]!, selections[0], customAnswers[0]);
		return chosen.length > 0 ? `A1: ${chosen.join(", ")}` : "";
	}
	const parts: string[] = [];
	for (let i = 0; i < questions.length; i++) {
		const chosen = formatQuestionAnswerParts(questions[i]!, selections[i], customAnswers[i]);
		if (chosen.length > 0) {
			parts.push(`A${i + 1}: ${chosen.join(", ")}`);
		}
	}
	return parts.join("\n");
}

function isQuestionAnswered(state: PendingQuestionState, idx: number): boolean {
	return (state.selections[idx]?.size ?? 0) > 0 || Boolean(state.customAnswers[idx]?.trim());
}

function buildQuestionCardMarkdown(state: PendingQuestionState): string {
	const total = state.questions.length;
	const idx = Math.max(0, Math.min(state.currentIndex, total - 1));
	const q = state.questions[idx]!;
	const selected = state.selections[idx] ?? new Set<number>();
	const customAns = state.customAnswers[idx]?.trim();
	const isAwaitingCustom = state.awaitingCustomIndex === idx;
	const isSingleQuick = total === 1 && !q.isMultiSelect;

	const title =
		total === 1
			? q.isMultiSelect
				? "### Question *(select all that apply)*"
				: "### Question"
			: `### Question ${idx + 1} of ${total}${q.isMultiSelect ? " *(multi-select)*" : ""}`;

	const optionRows = q.options.map((opt, optIdx) => {
		const isPicked = selected.has(optIdx);
		const isRec = /^\(Recommended\)/i.test(opt);
		const cleanOpt = escapeCell(opt);
		const mark = isPicked ? "✓ " : "";
		return `| ${optIdx + 1} | ${mark}${isRec ? `**${cleanOpt}**` : cleanOpt} |`;
	});
	if (customAns) {
		optionRows.push(`| ✎ | ✓ **Custom:** ${escapeCell(customAns)} |`);
	}

	const table = ["| # | Option |", "|--:|:-------|", ...optionRows].join("\n");

	const btnRows: string[] = [];
	if (isAwaitingCustom) {
		btnRows.push(
			`<tg-button-row><tg-button type="callback_data" data="q:${state.token}:custom_cancel">Cancel Custom</tg-button></tg-button-row>`,
		);
	} else {
		const allShort = q.options.every((o) => o.length <= 22);
		const perRow = allShort ? 2 : 1;
		let usedPrimary = false;
		for (let i = 0; i < q.options.length; i += perRow) {
			const slice = q.options.slice(i, i + perRow);
			const btns = slice
				.map((opt, offset) => {
					const optIdx = i + offset;
					const isPicked = selected.has(optIdx);
					const isRec = /^\(Recommended\)/i.test(opt);
					let style: "primary" | "success" | undefined;
					if (isPicked) {
						style = "success";
					} else if (isRec && !usedPrimary) {
						style = "primary";
						usedPrimary = true;
					}
					const styleAttr = style ? ` style="${style}"` : "";
					const prefix = isPicked ? "✓ " : `${optIdx + 1}. `;
					return `<tg-button type="callback_data"${styleAttr} data="q:${state.token}:${idx}:${optIdx}">${escapeHtml(`${prefix}${clipButtonLabel(opt)}`)}</tg-button>`;
				})
				.join("");
			btnRows.push(`<tg-button-row>${btns}</tg-button-row>`);
		}

		if (isSingleQuick) {
			btnRows.push(
				`<tg-button-row><tg-button type="callback_data" data="q:${state.token}:custom:0">✎ Custom answer</tg-button></tg-button-row>`,
			);
		} else {
			const answeredCount = state.questions.filter((_, i) => isQuestionAnswered(state, i)).length;
			const navBtns: string[] = [];
			if (idx > 0) {
				navBtns.push(
					`<tg-button type="callback_data" data="q:${state.token}:nav:${idx - 1}">‹ Prev</tg-button>`,
				);
			}
			navBtns.push(
				`<tg-button type="callback_data" data="q:${state.token}:custom:${idx}">${customAns ? "✎ Edit Custom" : "✎ Custom"}</tg-button>`,
			);
			if (idx < total - 1) {
				navBtns.push(
					`<tg-button type="callback_data" data="q:${state.token}:nav:${idx + 1}">Next ›</tg-button>`,
				);
			}
			btnRows.push(`<tg-button-row>${navBtns.join("")}</tg-button-row>`);

			const actionBtns: string[] = [];
			if (answeredCount > 0) {
				actionBtns.push(
					`<tg-button type="callback_data" style="success" data="q:${state.token}:submit">✓ Submit (${answeredCount}/${total})</tg-button>`,
				);
			}
			actionBtns.push(
				`<tg-button type="callback_data" data="q:${state.token}:cancel">Cancel</tg-button>`,
			);
			btnRows.push(`<tg-button-row>${actionBtns.join("")}</tg-button-row>`);
		}
	}

	const promptNotice = isAwaitingCustom
		? `\n\n<aside>ℹ\uFE0E Type and send your custom answer for Q${idx + 1} in chat now.</aside>`
		: "";

	const footerText = isAwaitingCustom
		? `Waiting for your typed answer for ==Q${idx + 1}==`
		: isSingleQuick
			? "Tap an option below, or reply with ==custom text=="
			: "Tap options or Custom, then ==Submit==";

	return [
		title,
		"",
		q.question,
		"",
		table + promptNotice,
		"",
		`<footer>${footerText}</footer>`,
		"",
		btnRows.join("\n"),
	].join("\n");
}

function buildAnsweredSummaryMarkdown(
	questions: readonly AcpQuestionItem[],
	selections: readonly ReadonlySet<number>[],
	customAnswers: readonly (string | undefined)[] = [],
): string {
	if (questions.length === 1) {
		const q = questions[0]!;
		const chosen = formatQuestionAnswerParts(q, selections[0], customAnswers[0]);
		return [
			"### ✓ Question Answered",
			"",
			`> ${q.question}`,
			"",
			`- **Selected:** ${chosen.join(", ") || "_none_"}`,
			"",
			"<footer>✓ Sent to ==Antigravity==</footer>",
		].join("\n");
	}
	const rows = questions.map((q, i) => {
		const chosen = formatQuestionAnswerParts(q, selections[i], customAnswers[i]);
		return `| ${i + 1} | ${escapeCell(q.question).slice(0, 64)} | **${escapeCell(chosen.join(", ") || "—")}** |`;
	});
	return [
		"### ✓ Questions Answered",
		"",
		"| # | Question | Answer |",
		"|--:|:---------|:-------|",
		...rows,
		"",
		"<footer>✓ Sent to ==Antigravity==</footer>",
	].join("\n");
}

/** Interactive Bot API 10.4 question broker for Antigravity's `ask_question` tool. */
export class QuestionBroker {
	private readonly api: Api;
	private readonly allowedUserIds: ReadonlySet<number>;
	private readonly pendingByToken = new Map<string, PendingQuestionState>();
	private readonly tokenByChat = new Map<string, string>();
	private readonly handledToolCallIds = new Map<string, Map<string, number>>();
	private readonly handledFingerprints = new Map<string, Map<string, number>>();
	private readonly inFlightToolCallIds = new Map<string, Set<string>>();
	private readonly inFlightFingerprints = new Map<string, Set<string>>();
	private readonly clearEpoch = new Map<string, number>();

	constructor(api: Api, allowedUserIds: ReadonlySet<number>) {
		this.api = api;
		this.allowedUserIds = allowedUserIds;
	}

	private isEntryActive(
		store: Map<string, Map<string, number>>,
		scope: string,
		id: string,
		now: number,
	): boolean {
		const bucket = store.get(scope);
		if (!bucket) return false;
		const expiresAt = bucket.get(id);
		if (expiresAt === undefined) return false;
		if (expiresAt <= now) {
			bucket.delete(id);
			if (bucket.size === 0) store.delete(scope);
			return false;
		}
		return true;
	}

	private recordEntry(
		store: Map<string, Map<string, number>>,
		scope: string,
		id: string,
		ttlMs: number,
		now: number,
	): void {
		let bucket = store.get(scope);
		if (!bucket) {
			bucket = new Map<string, number>();
		}
		setBounded(store, scope, bucket, MAX_HANDLED_SCOPES);
		for (const [entryId, expiresAt] of bucket) {
			if (expiresAt <= now) bucket.delete(entryId);
		}
		if (bucket.has(id)) {
			bucket.delete(id);
		}
		bucket.set(id, now + ttlMs);
		while (bucket.size > MAX_HANDLED_PER_SCOPE) {
			const oldest = bucket.keys().next().value;
			if (oldest === undefined) break;
			bucket.delete(oldest);
		}
	}

	private markHandled(state: PendingQuestionState, now = Date.now()): void {
		if (state.toolCallId) {
			this.recordEntry(
				this.handledToolCallIds,
				state.scopeKey,
				state.toolCallId,
				HANDLED_TOOL_CALL_TTL_MS,
				now,
			);
		}
		this.recordEntry(
			this.handledFingerprints,
			state.scopeKey,
			state.fingerprint,
			QUESTION_TTL_MS,
			now,
		);
	}

	private isQuestionOrCallHandled(
		scope: string,
		key: string,
		toolCallId: string | undefined,
		fingerprint: string | undefined,
	): boolean {
		const now = Date.now();
		if (toolCallId) {
			if (this.inFlightToolCallIds.get(scope)?.has(toolCallId)) return true;
			if (this.isEntryActive(this.handledToolCallIds, scope, toolCallId, now)) return true;
		}
		if (fingerprint) {
			if (this.inFlightFingerprints.get(scope)?.has(fingerprint)) return true;
			if (this.isEntryActive(this.handledFingerprints, scope, fingerprint, now)) return true;
		}
		const activeToken = this.tokenByChat.get(key);
		const active = activeToken ? this.pendingByToken.get(activeToken) : undefined;
		if (active && active.scopeKey === scope) {
			if (toolCallId && active.toolCallId === toolCallId) return true;
			if (fingerprint && active.fingerprint === fingerprint) return true;
		}
		return false;
	}

	isQuestionHandled(params: {
		readonly chatId: number;
		readonly threadId?: number;
		readonly sessionId?: string;
		readonly toolCallId?: string;
		readonly questions?: readonly AcpQuestionItem[];
	}): boolean {
		const key = chatKey(params.chatId, params.threadId);
		const scope = questionScopeKey(params.chatId, params.threadId, params.sessionId);
		const toolCallId = params.toolCallId?.trim() || undefined;
		const fingerprint =
			params.questions && params.questions.length > 0
				? buildQuestionFingerprint(params.questions)
				: undefined;
		if (!toolCallId && !fingerprint) return false;
		return this.isQuestionOrCallHandled(scope, key, toolCallId, fingerprint);
	}

	async sendQuestionCard(params: {
		readonly chatId: number;
		readonly threadId?: number;
		readonly replyMsgId?: number;
		readonly draftId?: number;
		readonly isFa?: boolean;
		readonly sessionId?: string;
		readonly toolCallId?: string;
		readonly questions: readonly AcpQuestionItem[];
	}): Promise<string | null> {
		if (params.questions.length === 0) return null;
		const key = chatKey(params.chatId, params.threadId);
		const scope = questionScopeKey(params.chatId, params.threadId, params.sessionId);
		const toolCallId = params.toolCallId?.trim() || undefined;
		const fingerprint = buildQuestionFingerprint(params.questions);

		if (this.isQuestionOrCallHandled(scope, key, toolCallId, fingerprint)) {
			return null;
		}

		this.clearForChat(params.chatId, params.threadId);
		const epoch = this.clearEpoch.get(key) ?? 0;

		if (toolCallId) {
			let set = this.inFlightToolCallIds.get(scope);
			if (!set) {
				set = new Set<string>();
				this.inFlightToolCallIds.set(scope, set);
			}
			set.add(toolCallId);
		}
		let fpSet = this.inFlightFingerprints.get(scope);
		if (!fpSet) {
			fpSet = new Set<string>();
			this.inFlightFingerprints.set(scope, fpSet);
		}
		fpSet.add(fingerprint);

		const token = randomBytes(5).toString("hex");
		const timer = setTimeout(() => {
			this.deleteState(token);
		}, QUESTION_TTL_MS);
		timer.unref?.();

		const state: PendingQuestionState = {
			token,
			chatKey: key,
			scopeKey: scope,
			chatId: params.chatId,
			threadId: params.threadId,
			toolCallId,
			fingerprint,
			isFa: params.isFa ?? false,
			questions: params.questions,
			selections: params.questions.map(() => new Set<number>()),
			customAnswers: params.questions.map(() => undefined),
			awaitingCustomIndex: null,
			currentIndex: 0,
			timer,
		};

		let sent: Awaited<ReturnType<typeof sendRichMessage>>;
		try {
			const md = buildQuestionCardMarkdown(state);
			sent = await sendRichMessage(this.api, params.chatId, md, {
				draftId: params.draftId,
				threadId: params.threadId,
				replyMsgId: params.replyMsgId,
				isFa: state.isFa,
				noCollapse: true,
			});
		} catch (err) {
			clearTimeout(timer);
			throw err;
		} finally {
			if (toolCallId) {
				const set = this.inFlightToolCallIds.get(scope);
				set?.delete(toolCallId);
				if (set && set.size === 0) this.inFlightToolCallIds.delete(scope);
			}
			const set = this.inFlightFingerprints.get(scope);
			set?.delete(fingerprint);
			if (set && set.size === 0) this.inFlightFingerprints.delete(scope);
		}

		if (!sent) {
			clearTimeout(timer);
			return null;
		}

		if (toolCallId) {
			this.recordEntry(
				this.handledToolCallIds,
				scope,
				toolCallId,
				HANDLED_TOOL_CALL_TTL_MS,
				Date.now(),
			);
		}

		if ((this.clearEpoch.get(key) ?? 0) !== epoch) {
			clearTimeout(timer);
			return null;
		}

		state.messageId = sent.message_id;
		this.pendingByToken.set(token, state);
		this.tokenByChat.set(key, token);
		return token;
	}

	clearForChat(chatId: number, threadId?: number): void {
		const key = chatKey(chatId, threadId);
		this.clearEpoch.set(key, (this.clearEpoch.get(key) ?? 0) + 1);
		const existingToken = this.tokenByChat.get(key);
		if (existingToken) {
			const existing = this.pendingByToken.get(existingToken);
			if (existing) {
				this.markHandled(existing);
			}
			this.deleteState(existingToken);
		}
	}

	/**
	 * Capture a typed Telegram message when a question is in `awaitingCustomIndex` mode.
	 * Returns `{ captured: true, submitText }` when ready to submit immediately (single-select 1Q),
	 * or `{ captured: true }` when updated in-place inside a multi-question/multi-select wizard.
	 */
	async tryCaptureCustomAnswer(
		chatId: number,
		threadId: number | undefined,
		rawText: string,
	): Promise<{ captured: boolean; submitText?: string }> {
		const trimmed = rawText.trim();
		if (!trimmed) return { captured: false };
		const key = chatKey(chatId, threadId);
		const token = this.tokenByChat.get(key);
		if (!token) return { captured: false };
		const state = this.pendingByToken.get(token);
		if (!state || state.awaitingCustomIndex === null) return { captured: false };

		const qIdx = state.awaitingCustomIndex;
		const q = state.questions[qIdx];
		if (!q) {
			state.awaitingCustomIndex = null;
			return { captured: false };
		}

		state.awaitingCustomIndex = null;
		state.customAnswers[qIdx] = trimmed;
		if (!q.isMultiSelect) {
			state.selections[qIdx]?.clear();
		}

		if (state.questions.length === 1 && !q.isMultiSelect) {
			const formatted = formatSubmittedAnswers(
				state.questions,
				state.selections,
				state.customAnswers,
			);
			this.markHandled(state);
			this.deleteState(token);
			if (state.messageId) {
				await editRichMessage(
					this.api,
					state.chatId,
					state.messageId,
					buildAnsweredSummaryMarkdown(state.questions, state.selections, state.customAnswers),
					{
						threadId: state.threadId,
						isFa: state.isFa,
						noCollapse: true,
						other: { reply_markup: { inline_keyboard: [] } },
					},
				).catch(() => {});
			}
			return { captured: true, submitText: formatted };
		}

		if (!q.isMultiSelect) {
			const nextUnanswered = state.questions.findIndex((_, i) => i > qIdx && !isQuestionAnswered(state, i));
			if (nextUnanswered !== -1) {
				state.currentIndex = nextUnanswered;
			}
		}

		if (state.messageId) {
			await editRichMessage(
				this.api,
				state.chatId,
				state.messageId,
				buildQuestionCardMarkdown(state),
				{ threadId: state.threadId, isFa: state.isFa, noCollapse: true },
			).catch(() => {});
		}
		return { captured: true };
	}

	private deleteState(token: string): void {
		const state = this.pendingByToken.get(token);
		if (!state) return;
		clearTimeout(state.timer);
		this.pendingByToken.delete(token);
		if (this.tokenByChat.get(state.chatKey) === token) {
			this.tokenByChat.delete(state.chatKey);
		}
	}

	async handleCallback(
		ctx: Context,
		onSubmitAnswer: (ctx: Context, answerText: string) => Promise<void>,
	): Promise<boolean> {
		const data = ctx.callbackQuery?.data;
		if (!data?.startsWith("q:")) return false;
		const userId = ctx.from?.id;
		if (!userId || !this.allowedUserIds.has(userId)) {
			await ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => {});
			return true;
		}

		const parts = data.split(":");
		const token = parts[1];
		const actionOrQIdx = parts[2];
		const valuePart = parts[3];
		if (!token || !actionOrQIdx) {
			await ctx.answerCallbackQuery({ text: "Invalid question action" }).catch(() => {});
			return true;
		}

		const state = this.pendingByToken.get(token);
		if (!state) {
			await ctx.answerCallbackQuery({ text: "Question already answered or expired" }).catch(() => {});
			return true;
		}
		if (ctx.chat && ctx.chat.id !== state.chatId) {
			await ctx.answerCallbackQuery({ text: "Chat mismatch", show_alert: true }).catch(() => {});
			return true;
		}

		const msgId = state.messageId ?? ctx.callbackQuery?.message?.message_id;

		if (actionOrQIdx === "cancel") {
			this.markHandled(state);
			this.deleteState(token);
			const ack = ctx.answerCallbackQuery({ text: "Question dismissed" }).catch(() => {});
			const edit = msgId
				? editRichMessage(
						this.api,
						state.chatId,
						msgId,
						"### ✗ Question Dismissed\n\n<footer>Dismissed by user</footer>",
						{
							threadId: state.threadId,
							isFa: state.isFa,
							noCollapse: true,
							other: { reply_markup: { inline_keyboard: [] } },
						},
					).catch(() => {})
				: Promise.resolve();
			await Promise.all([ack, edit]);
			return true;
		}

		if (actionOrQIdx === "custom") {
			const targetIdx = Number.parseInt(valuePart ?? "", 10);
			if (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx >= state.questions.length) {
				await ctx.answerCallbackQuery({ text: "Invalid question index" }).catch(() => {});
				return true;
			}
			state.currentIndex = targetIdx;
			state.awaitingCustomIndex = targetIdx;
			const ack = ctx.answerCallbackQuery({ text: `Type your answer for Q${targetIdx + 1}` }).catch(() => {});
			const edit = msgId
				? editRichMessage(this.api, state.chatId, msgId, buildQuestionCardMarkdown(state), {
						threadId: state.threadId,
						isFa: state.isFa,
						noCollapse: true,
					}).catch(() => {})
				: Promise.resolve();
			await Promise.all([ack, edit]);
			return true;
		}

		if (actionOrQIdx === "custom_cancel") {
			state.awaitingCustomIndex = null;
			const ack = ctx.answerCallbackQuery().catch(() => {});
			const edit = msgId
				? editRichMessage(this.api, state.chatId, msgId, buildQuestionCardMarkdown(state), {
						threadId: state.threadId,
						isFa: state.isFa,
						noCollapse: true,
					}).catch(() => {})
				: Promise.resolve();
			await Promise.all([ack, edit]);
			return true;
		}

		if (actionOrQIdx === "nav") {
			const nextIdx = Number.parseInt(valuePart ?? "", 10);
			if (Number.isInteger(nextIdx) && nextIdx >= 0 && nextIdx < state.questions.length) {
				state.currentIndex = nextIdx;
				state.awaitingCustomIndex = null;
			}
			const ack = ctx.answerCallbackQuery().catch(() => {});
			const edit = msgId
				? editRichMessage(this.api, state.chatId, msgId, buildQuestionCardMarkdown(state), {
						threadId: state.threadId,
						isFa: state.isFa,
						noCollapse: true,
					}).catch(() => {})
				: Promise.resolve();
			await Promise.all([ack, edit]);
			return true;
		}

		if (actionOrQIdx === "submit") {
			const formatted = formatSubmittedAnswers(
				state.questions,
				state.selections,
				state.customAnswers,
			);
			if (!formatted) {
				await ctx.answerCallbackQuery({ text: "Select at least one option first" }).catch(() => {});
				return true;
			}
			this.markHandled(state);
			this.deleteState(token);
			const ack = ctx.answerCallbackQuery({ text: "Answers submitted" }).catch(() => {});
			const edit = msgId
				? editRichMessage(
						this.api,
						state.chatId,
						msgId,
						buildAnsweredSummaryMarkdown(state.questions, state.selections, state.customAnswers),
						{
							threadId: state.threadId,
							isFa: state.isFa,
							noCollapse: true,
							other: { reply_markup: { inline_keyboard: [] } },
						},
					).catch(() => {})
				: Promise.resolve();
			await Promise.all([ack, edit]);
			await onSubmitAnswer(ctx, formatted);
			return true;
		}

		const qIdx = Number.parseInt(actionOrQIdx, 10);
		const optIdx = Number.parseInt(valuePart ?? "", 10);
		const q = Number.isInteger(qIdx) ? state.questions[qIdx] : undefined;
		const opt = q && Number.isInteger(optIdx) ? q.options[optIdx] : undefined;
		if (!q || !opt) {
			await ctx.answerCallbackQuery({ text: "Option out of range" }).catch(() => {});
			return true;
		}

		const sel = state.selections[qIdx] ?? new Set<number>();
		state.selections[qIdx] = sel;

		if (state.questions.length === 1 && !q.isMultiSelect) {
			sel.clear();
			sel.add(optIdx);
			state.customAnswers[qIdx] = undefined;
			const formatted = formatSubmittedAnswers(
				state.questions,
				state.selections,
				state.customAnswers,
			);
			this.markHandled(state);
			this.deleteState(token);
			const ack = ctx.answerCallbackQuery({ text: `Selected: ${clipButtonLabel(opt, 48)}` }).catch(() => {});
			const edit = msgId
				? editRichMessage(
						this.api,
						state.chatId,
						msgId,
						buildAnsweredSummaryMarkdown(state.questions, state.selections, state.customAnswers),
						{
							threadId: state.threadId,
							isFa: state.isFa,
							noCollapse: true,
							other: { reply_markup: { inline_keyboard: [] } },
						},
					).catch(() => {})
				: Promise.resolve();
			await Promise.all([ack, edit]);
			await onSubmitAnswer(ctx, formatted);
			return true;
		}

		if (q.isMultiSelect) {
			if (sel.has(optIdx)) {
				sel.delete(optIdx);
			} else {
				sel.add(optIdx);
			}
		} else {
			sel.clear();
			sel.add(optIdx);
			state.customAnswers[qIdx] = undefined;
			const nextUnanswered = state.questions.findIndex(
				(_, i) => i > qIdx && !isQuestionAnswered(state, i),
			);
			if (nextUnanswered !== -1) {
				state.currentIndex = nextUnanswered;
			}
		}

		const ack = ctx.answerCallbackQuery({ text: clipButtonLabel(opt, 48) }).catch(() => {});
		const edit = msgId
			? editRichMessage(this.api, state.chatId, msgId, buildQuestionCardMarkdown(state), {
					threadId: state.threadId,
					isFa: state.isFa,
					noCollapse: true,
				}).catch(() => {})
			: Promise.resolve();
		await Promise.all([ack, edit]);
		return true;
	}
}
