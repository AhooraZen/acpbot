import { existsSync } from "node:fs";
import type { Context } from "grammy";
import type { Message } from "grammy/types";
import type { AcpClient } from "../acp/client";
import { TELEGRAM_SYSTEM_PROMPT_APPEND } from "../acp/telegram-prompt";
import type { AcpPromptResult, AcpSessionUpdate } from "../acp/types";
import {
	renderGroupProgressRichMarkdown,
	renderTurnProgressMarkdown,
	TurnProgressTracker,
	wrapGroupCollapsedOutput,
} from "../acp/turn-progress";
import { formatTokenCount, resolveContextUsage } from "../acp/usage";
import type { AppConfig } from "../config";
import type { TelegramMcpBridge } from "../mcp/telegram-bridge";
import { type ChatSessionRecord, chatKey, normalizeThreadId, type SessionStore } from "../store";
import {
	cleanupTurnArtifacts,
	consumeTurnDraftId,
	registerActiveTurn,
	setActiveTurnStatus,
	unregisterActiveTurn,
} from "../telegram/utils/active-turns";
import { createLiveDraftStreamer } from "../telegram/utils/draft-streamer";
import {
	formatDurationShort,
	renderToolStatusTable,
	type ToolPipelineItem,
} from "../telegram/utils/formatter/cards";
import { escapeHtml } from "../telegram/utils/formatter/sanitizer";
import { enhanceReplyToRichMarkdown } from "../telegram/utils/rich-auto";
import {
	editRichMessage,
	getChatRateLimitRemainingMs,
	sendRichMessage,
} from "../telegram/utils/rich-dispatch";
import { ChatActionHeartbeat } from "../telegram/utils/typing";
import { cleanErrorMessage } from "../utils/secret-redactor";
import { buildPromptFromMessages } from "./media";
import { BYPASS_MODE_ID, type PermissionBroker } from "./permissions";
import {
	type AcpQuestionItem,
	extractQuestionsFromToolUpdate,
	type QuestionBroker,
	stripFallbackQuestionText,
} from "./questions";

const PERSIAN_ARABIC_RE = /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const NON_WHITESPACE_RE = /\S/;
const WHITESPACE_RUN_RE = /\s+/g;
const AUTHOR_RICH_TAG_RE =
	/<(?:details|aside|footer|blockquote|hr|tg-button-row|tg-collage|tg-slideshow|tg-map|tg-math-block)[\s/>]/i;
const ATX_HEADING_RE = /^\s*#{1,6}\s+\S/m;
const PIPE_TABLE_ROW_RE = /^\s*\|.+\|\s*$/m;
const BACKGROUND_TOOL_NAMES = new Set(["invoke_subagent", "swarm", "schedule", "run_command"]);
const THOUGHT_UPDATE_THROTTLE_MS = 900;
const GROUP_STATUS_THROTTLE_MS = 1_500;
const GROUP_THOUGHT_MAX_CHARS = 16_000;

function appendBoundedTail(existing: string, chunk: string, maxChars: number): string {
	const combined = existing + chunk;
	if (combined.length <= maxChars) return combined;
	const keepFrom = combined.length - (maxChars - 2);
	let cut = keepFrom;
	const code = combined.charCodeAt(cut);
	if (code >= 0xdc00 && code <= 0xdfff) cut += 1;
	return `…\n${combined.slice(cut)}`;
}

export interface BotDeps {
	readonly config: AppConfig;
	readonly store: SessionStore;
	readonly acp: AcpClient;
	readonly permissions: PermissionBroker;
	readonly mcpBridge: TelegramMcpBridge;
	readonly questions?: QuestionBroker;
}

const STEER_SNAPSHOT_MIN_CHARS = 80;
const chatTurnQueues = new Map<string, Promise<void>>();

function enqueueChatTurn(key: string, fn: () => Promise<void>): Promise<void> {
	const prev = chatTurnQueues.get(key) ?? Promise.resolve();
	const next = prev.catch(() => {}).then(fn);
	const tracked = next.finally(() => {
		if (chatTurnQueues.get(key) === tracked) {
			chatTurnQueues.delete(key);
		}
	});
	chatTurnQueues.set(key, tracked);
	return tracked;
}

export interface ActiveSessionHandle {
	readonly sessionId: string;
	readonly cwd: string;
	readonly record: ChatSessionRecord;
}

function mapToolStatus(status: string | undefined): "running" | "done" | "error" {
	const s = (status ?? "").toLowerCase();
	if (s === "completed" || s === "done" || s === "succeeded") return "done";
	if (s === "failed" || s === "error" || s === "cancelled" || s === "rejected") return "error";
	return "running";
}

function summarizeArgs(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const obj = args as Record<string, unknown>;
	const candidate =
		obj.CommandLine ??
		obj.Path ??
		obj.AbsolutePath ??
		obj.TargetFile ??
		obj.SearchPath ??
		obj.query ??
		obj.Query ??
		obj.url;
	if (typeof candidate === "string" && candidate.trim()) {
		const single = candidate.replace(WHITESPACE_RUN_RE, " ").trim();
		return single.length > 72 ? `${single.slice(0, 69)}...` : single;
	}
	return "";
}

/** Extract the last non-empty trimmed line without allocating split/filter arrays. */
function extractLastNonEmptyLine(text: string): string {
	let end = text.length;
	while (end > 0) {
		const nl = text.lastIndexOf("\n", end - 1);
		const slice = text.slice(nl + 1, end).trim();
		if (slice.length > 0) return slice;
		if (nl < 0) break;
		end = nl;
	}
	return "";
}

/** Render a native Bot API 10.4 `<aside>` error card with safe HTML escaping inside inline code. */
function formatErrorCard(errText: string): string {
	const raw = errText.replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim() || "Unknown error";
	const compact = raw.length > 600 ? `${raw.slice(0, 597)}...` : raw;
	return `<aside>⚠\uFE0E **Error:** \`${escapeHtml(compact)}\`<cite>Turn failed</cite></aside>`;
}

/** Format model display name with effort level when the model exposes a thought_level option. */
export function formatModelWithEffort(
	cache: ReturnType<BotDeps["acp"]["getSessionCache"]>,
	fallbackModelId?: string | null,
): string | undefined {
	const modelOpt = cache?.configOptions.find((o) => o.id === "model");
	const modelName =
		modelOpt?.options.find((o) => o.value === modelOpt.currentValue)?.name ??
		cache?.models?.currentModelId ??
		fallbackModelId ??
		undefined;
	if (!modelName) return undefined;
	const effortOpt = cache?.configOptions.find((o) => o.id === "thought_level");
	if (!effortOpt || effortOpt.options.length === 0 || !effortOpt.currentValue) {
		return modelName;
	}
	const effortLabel =
		effortOpt.options.find((o) => o.value === effortOpt.currentValue)?.name ??
		effortOpt.currentValue;
	const trimmed = effortLabel.trim();
	if (!trimmed || trimmed.toLowerCase() === "default") return modelName;
	if (modelName.toLowerCase().includes(trimmed.toLowerCase())) return modelName;
	return `${modelName} ${trimmed}`;
}

const EFFORT_FALLBACK_LADDER = ["xhigh", "high", "medium", "low"] as const;

export async function applyThoughtLevelWithFallback(
	acp: AcpClient,
	sessionId: string,
	desiredLevel: string,
): Promise<string | null> {
	if (!desiredLevel) return null;
	const cache = acp.getSessionCache(sessionId);
	const effortOpt = cache?.configOptions.find((o) => o.id === "thought_level");
	const options = effortOpt?.options ?? [];

	let target: string | undefined;
	if (effortOpt && options.length === 0) {
		return null;
	}
	if (options.length === 0) {
		target = desiredLevel;
	} else if (options.some((o) => o.value === desiredLevel)) {
		target = desiredLevel;
	} else if (desiredLevel === "none" || desiredLevel === "off") {
		target = options.find((o) => o.value === "none" || o.value === "off")?.value;
	} else {
		const idx = EFFORT_FALLBACK_LADDER.indexOf(
			desiredLevel as (typeof EFFORT_FALLBACK_LADDER)[number],
		);
		const candidates = idx >= 0 ? EFFORT_FALLBACK_LADDER.slice(idx + 1) : EFFORT_FALLBACK_LADDER;
		target =
			candidates.find((c) => options.some((o) => o.value === c)) ??
			options.find((o) => o.value !== "none" && o.value !== "off")?.value;
	}

	if (!target) return null;
	await acp.setConfigOption(sessionId, "thought_level", target).catch((err) => {
		const msg = err instanceof Error ? err.message : String(err ?? "");
		if (!msg.includes("-32602") && !msg.includes("not offered for model")) {
			console.warn("[turn] failed to apply persisted thought_level:", err);
		}
	});
	return target;
}

export async function applyPersistedSettings(
	acp: AcpClient,
	sessionId: string,
	rec: ChatSessionRecord,
): Promise<void> {
	const cache = acp.getSessionCache(sessionId);
	const parallelOps: Promise<unknown>[] = [];

	if (rec.modeId === BYPASS_MODE_ID) {
		const hasAuto = cache?.modes?.availableModes.some((m) => m.id === "auto");
		if (hasAuto && cache?.modes?.currentModeId !== "auto") {
			parallelOps.push(acp.setMode(sessionId, "auto").catch(() => {}));
		}
	} else if (rec.modeId && cache?.modes?.currentModeId !== rec.modeId) {
		parallelOps.push(
			acp.setMode(sessionId, rec.modeId).catch((err) => {
				console.warn("[turn] failed to apply persisted mode:", err);
			}),
		);
	}
	let needsModelChange = false;
	if (rec.modelId) {
		const modelOpt = cache?.configOptions.find((o) => o.id === "model");
		const activeModel = modelOpt?.currentValue ?? cache?.models?.currentModelId;
		if (activeModel !== rec.modelId) {
			needsModelChange = true;
			const inConfigOpts = modelOpt?.options.some((o) => o.value === rec.modelId);
			if (inConfigOpts) {
				parallelOps.push(
					acp.setConfigOption(sessionId, "model", rec.modelId).catch((err) => {
						console.warn("[turn] failed to apply persisted model config:", err);
					}),
				);
			} else {
				parallelOps.push(
					acp.setModel(sessionId, rec.modelId).catch((err) => {
						console.warn("[turn] failed to apply persisted model:", err);
					}),
				);
			}
		}
	}
	if (!needsModelChange && rec.thoughtLevel) {
		const effortOpt = cache?.configOptions.find((o) => o.id === "thought_level");
		if (effortOpt?.currentValue !== rec.thoughtLevel) {
			parallelOps.push(applyThoughtLevelWithFallback(acp, sessionId, rec.thoughtLevel));
		}
	}
	if (parallelOps.length > 0) {
		await Promise.all(parallelOps);
	}
	if (needsModelChange && rec.thoughtLevel) {
		const updatedCache = acp.getSessionCache(sessionId);
		const effortOpt = updatedCache?.configOptions.find((o) => o.id === "thought_level");
		if (effortOpt?.currentValue !== rec.thoughtLevel) {
			await applyThoughtLevelWithFallback(acp, sessionId, rec.thoughtLevel);
		}
	}
}

/** Create and persist a fresh ACP session bound to the Telegram MCP bridge. */
export async function startFreshChatSession(params: {
	readonly deps: BotDeps;
	readonly chatId: number;
	readonly threadId?: number;
	readonly cwd: string;
	readonly additionalDirs?: readonly string[];
	readonly applySavedSettings?: boolean;
}): Promise<ActiveSessionHandle> {
	const { deps, chatId, threadId, cwd, additionalDirs, applySavedSettings = true } = params;
	const key = chatKey(chatId, threadId);
	const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	const dirs = additionalDirs ?? rec.additionalDirs;

	deps.mcpBridge.registerTarget(key, { chatId, threadId, cwd, additionalDirs: dirs });
	const created = await deps.acp.newSession({
		cwd,
		additionalDirectories: dirs,
		mcpServers: [deps.mcpBridge.getServerSpec(key)],
		systemPromptAppend: TELEGRAM_SYSTEM_PROMPT_APPEND,
	});
	if (applySavedSettings) {
		await applyPersistedSettings(deps.acp, created.sessionId, rec);
	}
	deps.store.upsertChatSession(key, {
		sessionId: created.sessionId,
		cwd,
		additionalDirs: dirs,
		title: null,
	});
	const updated = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	return { sessionId: created.sessionId, cwd, record: updated };
}

/** Resume an existing ACP session bound to the Telegram MCP bridge. */
export async function resumeChatSession(params: {
	readonly deps: BotDeps;
	readonly chatId: number;
	readonly threadId?: number;
	readonly sessionId: string;
	readonly cwd: string;
	readonly title?: string | null;
}): Promise<ActiveSessionHandle> {
	const { deps, chatId, threadId, sessionId, cwd, title } = params;
	const key = chatKey(chatId, threadId);
	const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	const effectiveCwd =
		cwd && existsSync(cwd)
			? cwd
			: existsSync(rec.cwd)
				? rec.cwd
				: deps.config.defaultCwd;
	const nextAdditionalDirs = effectiveCwd !== rec.cwd ? [] : rec.additionalDirs;
	deps.mcpBridge.registerTarget(key, {
		chatId,
		threadId,
		cwd: effectiveCwd,
		additionalDirs: nextAdditionalDirs,
	});
	let resumed;
	try {
		resumed = await deps.acp.resumeSession({
			sessionId,
			cwd: effectiveCwd,
			mcpServers: [deps.mcpBridge.getServerSpec(key)],
			systemPromptAppend: TELEGRAM_SYSTEM_PROMPT_APPEND,
		});
	} catch (err) {
		console.warn(`[turn] resumeSession(${sessionId}) failed, trying loadSession:`, err);
		resumed = await deps.acp.loadSession({
			sessionId,
			cwd: effectiveCwd,
			mcpServers: [deps.mcpBridge.getServerSpec(key)],
			systemPromptAppend: TELEGRAM_SYSTEM_PROMPT_APPEND,
		});
	}
	await applyPersistedSettings(deps.acp, resumed.sessionId, rec).catch((err) => {
		console.warn("[turn] failed to apply persisted settings on resume:", err);
	});
	deps.store.upsertChatSession(key, {
		sessionId: resumed.sessionId,
		cwd: effectiveCwd,
		additionalDirs: nextAdditionalDirs,
		...(title !== undefined ? { title } : {}),
	});
	const updated = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	return { sessionId: resumed.sessionId, cwd: effectiveCwd, record: updated };
}

/** Ensure chat/topic has an attached ACP session, resuming or creating as needed. */
export async function ensureChatSession(
	deps: BotDeps,
	chatId: number,
	threadId?: number,
	existingRec?: ChatSessionRecord,
): Promise<ActiveSessionHandle> {
	const key = chatKey(chatId, threadId);
	const rec = existingRec ?? deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	deps.mcpBridge.registerTarget(key, {
		chatId,
		threadId,
		cwd: rec.cwd,
		additionalDirs: rec.additionalDirs,
	});

	if (rec.sessionId && deps.acp.isSessionAttached(rec.sessionId)) {
		return { sessionId: rec.sessionId, cwd: rec.cwd, record: rec };
	}

	if (rec.sessionId) {
		try {
			return await resumeChatSession({
				deps,
				chatId,
				threadId,
				sessionId: rec.sessionId,
				cwd: rec.cwd,
			});
		} catch (err) {
			console.warn(`[turn] resumeSession(${rec.sessionId}) failed, starting fresh:`, err);
		}
	}

	return startFreshChatSession({
		deps,
		chatId,
		threadId,
		cwd: rec.cwd,
		additionalDirs: rec.additionalDirs,
		applySavedSettings: true,
	});
}

const DEFAULT_BG_COMMAND_IDLE_MS = 4_000;
const DEFAULT_LONG_RUNNING_FLUSH_MS = 30_000;
const DEFAULT_PARTIAL_EDIT_THROTTLE_MS = 2_000;

export interface RunTurnOptions {
	readonly overrideText?: string;
	readonly messages?: readonly Message[];
	readonly bgCommandIdleMs?: number;
	readonly longRunningFlushMs?: number;
	readonly partialEditThrottleMs?: number;
}

/** Execute one Antigravity turn for a Telegram message, album, or slash pass-through. */
export async function runTurn(
	ctx: Context,
	deps: BotDeps,
	options?: RunTurnOptions,
): Promise<void> {
	const primaryMsg = options?.messages?.[0] ?? ctx.message ?? ctx.editedMessage;
	const chatId = ctx.chat?.id;
	if (!primaryMsg || !chatId) return;

	const threadId = normalizeThreadId(primaryMsg);
	const key = chatKey(chatId, threadId);
	await enqueueChatTurn(key, () =>
		executeTurn(ctx, deps, primaryMsg, options?.messages ?? [primaryMsg], options),
	);
}

async function executeTurn(
	ctx: Context,
	deps: BotDeps,
	msg: Message,
	messages: readonly Message[],
	options?: RunTurnOptions,
): Promise<void> {
	const overrideText = options?.overrideText;
	const bgCommandIdleMs = options?.bgCommandIdleMs ?? DEFAULT_BG_COMMAND_IDLE_MS;
	const longRunningFlushMs = options?.longRunningFlushMs ?? DEFAULT_LONG_RUNNING_FLUSH_MS;
	const partialEditThrottleMs = options?.partialEditThrottleMs ?? DEFAULT_PARTIAL_EDIT_THROTTLE_MS;
	const chatId = msg.chat.id;
	const threadId = normalizeThreadId(msg);
	const userId = ctx.from?.id;
	const key = chatKey(chatId, threadId);

	deps.questions?.clearForChat(chatId, threadId);

	const ac = new AbortController();
	const token = registerActiveTurn(chatId, ac, undefined, userId);
	const heartbeat = new ChatActionHeartbeat({
		api: ctx.api,
		chatId,
		threadId,
		initialAction: "typing",
		signal: ac.signal,
	});
	heartbeat.start();

	const draftStreamer = createLiveDraftStreamer({
		api: ctx.api,
		chatId,
		threadId,
		signal: ac.signal,
		userId,
		throttleMs: 250,
	});

	const isPrivate = chatId > 0;
	const canUseDraft = () => isPrivate && draftStreamer.isSupported();
	let sessionId: string | null = null;
	let unsubscribe: (() => void) | null = null;
	let groupStatusMsgId: number | undefined;
	let groupStatusInitPromise: Promise<void> | null = null;
	let groupStatusEditInFlight: Promise<void> | null = null;
	let groupStatusTimer: ReturnType<typeof setTimeout> | null = null;
	let lastGroupStatusMd = "";
	let bgIdleTimer: ReturnType<typeof setTimeout> | null = null;
	let longRunningTimer: ReturnType<typeof setTimeout> | null = null;
	let partialEditTimer: ReturnType<typeof setTimeout> | null = null;
	const flushState: { inFlight: Promise<void> | null } = { inFlight: null };
	let flushedMsgId: number | undefined;
	let lastFlushedMarkdown = "";
	let lastPartialEditAt = 0;
	let turnFinished = false;
	let stoppedDelivered = false;
	let draftHandoffClaimed = false;
	let deliverStoppedSnapshot: ((usage?: AcpPromptResult["usage"], steered?: boolean) => Promise<void>) | null = null;

	const claimDraftId = (): number | undefined => {
		if (!isPrivate) return undefined;
		if (draftHandoffClaimed) return 0;
		draftHandoffClaimed = true;
		const consumed = consumeTurnDraftId(chatId, userId);
		if (!draftStreamer.isSupported() && !consumed.draftWasSent) return 0;
		return consumed.draftId ?? draftStreamer.draftId;
	};

	const clearGroupStatus = async () => {
		if (groupStatusTimer) {
			clearTimeout(groupStatusTimer);
			groupStatusTimer = null;
		}
		if (groupStatusInitPromise) {
			await groupStatusInitPromise.catch(() => {});
			groupStatusInitPromise = null;
		}
		if (groupStatusEditInFlight) {
			await groupStatusEditInFlight.catch(() => {});
			groupStatusEditInFlight = null;
		}
		if (groupStatusMsgId !== undefined) {
			const msgToDelete = groupStatusMsgId;
			groupStatusMsgId = undefined;
			await ctx.api.deleteMessage(chatId, msgToDelete).catch(() => {});
		}
	};

	const clearFlushTimers = () => {
		if (groupStatusTimer) {
			clearTimeout(groupStatusTimer);
			groupStatusTimer = null;
		}
		if (bgIdleTimer) {
			clearTimeout(bgIdleTimer);
			bgIdleTimer = null;
		}
		if (longRunningTimer) {
			clearTimeout(longRunningTimer);
			longRunningTimer = null;
		}
		if (partialEditTimer) {
			clearTimeout(partialEditTimer);
			partialEditTimer = null;
		}
	};

	try {
		const rawLeadText = overrideText ?? msg.text ?? msg.caption ?? "";
		let isFa = rawLeadText.length > 0 && PERSIAN_ARABIC_RE.test(rawLeadText);
		let thinkingStarted = false;
		if (canUseDraft() && rawLeadText.trim().length > 0) {
			draftStreamer.startThinking(isFa);
			thinkingStarted = true;
		}

		const storedRec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
		const [session, blocks] = await Promise.all([
			ensureChatSession(deps, chatId, threadId, storedRec),
			buildPromptFromMessages({
				api: ctx.api,
				config: deps.config,
				messages,
				cwd: storedRec.cwd,
				overrideText,
				selfBotId: ctx.me?.id,
			}),
		]);
		sessionId = session.sessionId;
		let currentRecord: ChatSessionRecord = session.record;
		deps.mcpBridge.registerTarget(key, {
			chatId,
			threadId,
			cwd: session.cwd,
			additionalDirs: currentRecord.additionalDirs,
			replyMsgId: msg.message_id,
		});
		deps.permissions.bindSession(sessionId, {
			chatId,
			threadId,
			userId,
			autoApprove: currentRecord.modeId === BYPASS_MODE_ID,
		});

		if (blocks.length === 0) {
			if (thinkingStarted) {
				await draftStreamer.clearOnAbort();
			}
			return;
		}
		if (ac.signal.aborted) {
			if (thinkingStarted) {
				await draftStreamer.clearOnAbort();
			}
			await cleanupTurnArtifacts(
				ctx.api as unknown as Parameters<typeof cleanupTurnArtifacts>[0],
				chatId,
				userId,
			);
			return;
		}

		const turnStartedAt = Date.now();
		if (!isFa) {
			const initialTextSample = blocks.find((b) => b.type === "text")?.text ?? "";
			if (initialTextSample && PERSIAN_ARABIC_RE.test(initialTextSample)) {
				isFa = true;
			}
		}

		if (canUseDraft()) {
			if (!thinkingStarted) {
				draftStreamer.startThinking(isFa);
				thinkingStarted = true;
			}
		} else {
			const initialGroupMd = renderGroupProgressRichMarkdown({
				tools: [],
				steps: [],
				tasks: [],
				elapsedMs: 0,
			});
			lastGroupStatusMd = initialGroupMd;
			groupStatusInitPromise = sendRichMessage(ctx.api, chatId, initialGroupMd, {
				threadId,
				replyMsgId: msg.message_id,
				isFa,
				noCollapse: true,
			})
				.then((sent) => {
					if (!sent?.message_id) return;
					if (turnFinished || ac.signal.aborted || flushedMsgId !== undefined) {
						void ctx.api.deleteMessage(chatId, sent.message_id).catch(() => {});
						return;
					}
					groupStatusMsgId = sent.message_id;
					if (
						tools.length > 0 ||
						progress.getSteps().length > 0 ||
						progress.getTasks().length > 0
					) {
						maybeUpdateGroupStatus();
					}
				})
				.catch(() => {});
		}

		let accumulatedText = "";
		let hasNonWhitespaceText = false;
		let groupThoughtText = "";
		const groupIntermediateChunks: string[] = [];
		let groupToolAfterText = false;
		let groupVisibleStartOffset = 0;
		let groupPendingBoundary = 0;
		let lastThoughtPreview = "";
		let lastThoughtUpdateAt = 0;
		let pendingQuestions: AcpQuestionItem[] = [];
		let pendingQuestionToolCallId: string | undefined;
		const tools: ToolPipelineItem[] = [];
		const toolIndex = new Map<string, number>();
		let toolVersion = 0;
		let cachedToolTableKey = "";
		let cachedToolTable = "";
		let roundCounter = 0;
		let lastGroupEditAt = 0;
		let hasActiveTasks = false;
		let hasRunningBgCommands = false;
		let lastActivityAt = 0;
		const progress = new TurnProgressTracker(() => ({
			cache: sessionId ? deps.acp.getSessionCache(sessionId) : undefined,
			record: currentRecord,
		}));
		const allowedRoots = [session.cwd, ...currentRecord.additionalDirs];

		const computeTurnTokens = (usage?: AcpPromptResult["usage"]): number =>
			usage?.totalTokens && usage.totalTokens > 0
				? usage.totalTokens
				: (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) + (usage?.thoughtTokens ?? 0);

		const getToolListSnapshot = (finalizeTools = false): ToolPipelineItem[] => {
			if (!finalizeTools) return tools;
			let hasRunning = false;
			for (let i = 0; i < tools.length; i++) {
				if (tools[i]!.status === "running") {
					hasRunning = true;
					break;
				}
			}
			if (!hasRunning) return tools;
			const now = Date.now();
			return tools.map((item) =>
				item.status === "running"
					? {
							...item,
							status: "done" as const,
							endTime: now,
							durationMs: Math.max(0, now - item.startTime),
						}
					: item,
			);
		};

		const renderToolsParts = (
			orderedTools: ToolPipelineItem[],
			turnTokens: number,
			finalized: boolean,
		): { summary: string; body: string } | null => {
			if (orderedTools.length === 0) return null;
			let totalDurMs = 0;
			let errorCount = 0;
			let hasRunning = false;
			for (let i = 0; i < orderedTools.length; i++) {
				const it = orderedTools[i]!;
				totalDurMs += it.durationMs ?? 0;
				if (it.status === "error") errorCount += 1;
				else if (it.status === "running") hasRunning = true;
			}
			const cacheKey = hasRunning ? "" : `${toolVersion}:${isFa ? 1 : 0}:${finalized ? 1 : 0}`;
			let table: string;
			if (cacheKey && cacheKey === cachedToolTableKey) {
				table = cachedToolTable;
			} else {
				table = renderToolStatusTable(orderedTools, isFa);
				if (cacheKey) {
					cachedToolTableKey = cacheKey;
					cachedToolTable = table;
				}
			}
			const errPart = errorCount > 0 ? ` · ${errorCount} failed` : "";
			const durPart = totalDurMs > 0 ? ` · ${formatDurationShort(totalDurMs, isFa)}` : "";
			const tokenPart = turnTokens > 0 ? ` · ${formatTokenCount(turnTokens)} tok` : "";
			const body = table || orderedTools.map((t) => `- \`${t.name}\` (${t.status})`).join("\n");
			return {
				summary: `Tools (${orderedTools.length})${errPart}${durPart}${tokenPart}`,
				body,
			};
		};

		const renderToolsDetailsSection = (
			orderedTools: ToolPipelineItem[],
			turnTokens: number,
			finalized: boolean,
		): string => {
			const parts = renderToolsParts(orderedTools, turnTokens, finalized);
			if (!parts) return "";
			return `<details><summary>${parts.summary}</summary>\n\n${parts.body}\n\n</details>`;
		};

		const getGroupIntermediateOutput = (): string =>
			groupIntermediateChunks.length > 0 ? groupIntermediateChunks.join("\n\n") : "";

		const buildFooterTag = (usage?: AcpPromptResult["usage"], highlightPrefix?: string): string => {
			const cache = sessionId ? deps.acp.getSessionCache(sessionId) : undefined;
			const modelName = formatModelWithEffort(cache, currentRecord.modelId);
			const turnTokens = computeTurnTokens(usage);
			const ctxUsage = cache?.usage ? resolveContextUsage(cache.usage) : undefined;
			const metaParts: string[] = [];
			if (highlightPrefix) {
				metaParts.push(`==${escapeHtml(highlightPrefix)}==`);
			}
			if (modelName) {
				metaParts.push(escapeHtml(modelName));
			}
			if (turnTokens > 0) {
				metaParts.push(escapeHtml(`${formatTokenCount(turnTokens)} tok`));
			}
			if (ctxUsage) {
				const ctxText =
					ctxUsage.pct >= 80
						? `${ctxUsage.ratioText} (${ctxUsage.pctText}) · /compact`
						: `${ctxUsage.ratioText} (${ctxUsage.pctText})`;
				metaParts.push(escapeHtml(ctxText));
			}
			return metaParts.length > 0 ? `<footer>${metaParts.join(" · ")}</footer>` : "";
		};

		const buildStillRunningNotice = (): string => {
			const names = progress
				.getRunningTaskNames()
				.slice(0, 6)
				.map((n) => `\`${n.replace(/`/g, "")}\``);
			return names.length > 0
				? `> ↻ **Still running:** ${names.join(", ")} — updates will edit this message.`
				: "> ↻ **Background work still running** — updates will edit this message.";
		};

		const buildTurnResponseMarkdown = (opts?: {
			stopReason?: string;
			usage?: AcpPromptResult["usage"];
			stoppedByUser?: boolean;
			steered?: boolean;
			stillRunning?: boolean;
			finalizeTools?: boolean;
			computeStructure?: boolean;
		}): {
			markdown: string;
			hasAuthorStructure: boolean;
			orderedTools: ToolPipelineItem[];
			progressSection: string;
		} => {
			const finalizeTools = Boolean(opts?.finalizeTools);
			const orderedTools = getToolListSnapshot(finalizeTools);
			const visibleSource = !isPrivate
				? accumulatedText.slice(groupVisibleStartOffset)
				: accumulatedText;
			const rawReply = visibleSource.trim();
			const baseReplyMarkdown = rawReply
				? enhanceReplyToRichMarkdown(rawReply, { isFa })
				: opts?.steered
					? "_Steered to new instruction._"
					: opts?.stoppedByUser
						? "_Stopped before generating output._"
						: opts?.stillRunning
							? "_Working in the background…_"
							: opts?.stopReason === "cancelled"
								? "_Turn cancelled._"
								: "_Completed with no text output._";

			const turnTokens = computeTurnTokens(opts?.usage);
			const highlightLabel = opts?.steered
				? "Steered"
				: opts?.stoppedByUser
					? "Stopped"
					: undefined;
			const footerTag = buildFooterTag(opts?.usage, highlightLabel);

			if (!isPrivate) {
				const progressSection = renderTurnProgressMarkdown({
					steps: progress.getSteps(),
					tasks: progress.getTasks(),
					maxChars: 1400,
					collapsibleSteps: false,
					swarmTitle: progress.getSwarmTitle(),
				});
				const toolParts = renderToolsParts(orderedTools, turnTokens, finalizeTools);
				const toolsMarkdown = toolParts ? `**${toolParts.summary}**\n\n${toolParts.body}` : "";
				const isFinalComplete =
					Boolean(opts?.finalizeTools) &&
					!opts?.stillRunning &&
					!opts?.stoppedByUser &&
					!opts?.steered;
				const intermediateOutput = isFinalComplete ? "" : getGroupIntermediateOutput();
				const markdown = wrapGroupCollapsedOutput({
					body: baseReplyMarkdown,
					thoughtText: groupThoughtText,
					intermediateOutput,
					progressMarkdown: progressSection,
					toolsMarkdown,
					notice: opts?.stillRunning ? buildStillRunningNotice() : undefined,
					footer: footerTag,
				});
				const hasDetails =
					Boolean(groupThoughtText.trim()) ||
					Boolean(intermediateOutput) ||
					Boolean(progressSection) ||
					Boolean(toolsMarkdown);
				const hasAuthorStructure = opts?.computeStructure === false
					? true
					: hasDetails ||
						Boolean(opts?.stillRunning) ||
						(markdown.includes("<") && AUTHOR_RICH_TAG_RE.test(markdown)) ||
						(markdown.includes("#") && ATX_HEADING_RE.test(markdown)) ||
						(markdown.includes("|") && PIPE_TABLE_ROW_RE.test(markdown));
				return { markdown, hasAuthorStructure, orderedTools, progressSection };
			}

			let markdown = baseReplyMarkdown;
			const progressSection = progress.renderFinal(1400);
			if (progressSection) {
				markdown = `${markdown}\n\n${progressSection}`;
			}

			const hasAuthorStructure = opts?.computeStructure === false
				? true
				: orderedTools.length > 0 ||
					Boolean(progressSection) ||
					Boolean(opts?.stillRunning) ||
					(markdown.includes("<") && AUTHOR_RICH_TAG_RE.test(markdown)) ||
					(markdown.includes("#") && ATX_HEADING_RE.test(markdown)) ||
					(markdown.includes("|") && PIPE_TABLE_ROW_RE.test(markdown));

			if (orderedTools.length > 0) {
				const toolSection = renderToolsDetailsSection(orderedTools, turnTokens, finalizeTools);
				markdown = `${markdown}\n\n${toolSection}`;
			}

			if (opts?.stillRunning) {
				markdown = `${markdown.trimEnd()}\n\n${buildStillRunningNotice()}`;
			}

			if (footerTag) {
				markdown = `${markdown.trimEnd()}\n\n${footerTag}`;
			}

			return { markdown, hasAuthorStructure, orderedTools, progressSection };
		};

		const flushOrEditPartial = async (stillRunning: boolean, usage?: AcpPromptResult["usage"]) => {
			if (turnFinished || ac.signal.aborted) return;
			const built = buildTurnResponseMarkdown({
				stillRunning,
				usage,
				computeStructure: false,
			});
			if (flushedMsgId !== undefined && built.markdown === lastFlushedMarkdown) return;
			lastFlushedMarkdown = built.markdown;
			lastPartialEditAt = Date.now();

			if (flushedMsgId === undefined) {
				draftStreamer.finalize?.();
				await Promise.all([draftStreamer.waitForInFlight?.(), clearGroupStatus()]);
				if (turnFinished || ac.signal.aborted) return;
				const sent = await sendRichMessage(ctx.api, chatId, built.markdown, {
					draftId: claimDraftId(),
					threadId,
					replyMsgId: msg.message_id,
					isFa,
					noCollapse: true,
					allowedRoots,
				});
				if (sent?.message_id) {
					flushedMsgId = sent.message_id;
				}
				return;
			}

			const edited = await editRichMessage(ctx.api, chatId, flushedMsgId, built.markdown, {
				threadId,
				isFa,
				noCollapse: true,
				allowedRoots,
				skipIfRateLimited: true,
			}).catch(() => undefined);
			if (edited && typeof edited === "object" && "message_id" in edited && typeof edited.message_id === "number") {
				flushedMsgId = edited.message_id;
			}
		};

		const triggerPartialFlush = () => {
			if (turnFinished || ac.signal.aborted) return;
			const run = async () => {
				await flushOrEditPartial(hasActiveTasks);
			};
			if (flushState.inFlight) {
				flushState.inFlight = flushState.inFlight.then(run, run);
			} else {
				flushState.inFlight = run().finally(() => {
					flushState.inFlight = null;
				});
			}
		};

		const schedulePartialEdit = () => {
			if (turnFinished || ac.signal.aborted || flushedMsgId === undefined) return;
			const elapsed = Date.now() - lastPartialEditAt;
			if (elapsed >= partialEditThrottleMs) {
				if (partialEditTimer) {
					clearTimeout(partialEditTimer);
					partialEditTimer = null;
				}
				triggerPartialFlush();
				return;
			}
			if (partialEditTimer) return;
			partialEditTimer = setTimeout(() => {
				partialEditTimer = null;
				triggerPartialFlush();
			}, Math.max(50, partialEditThrottleMs - elapsed));
			partialEditTimer.unref?.();
		};

		const hasRunningForegroundTool = (): boolean => {
			for (let i = 0; i < tools.length; i++) {
				const t = tools[i]!;
				if (t.status === "running" && !BACKGROUND_TOOL_NAMES.has(t.name)) {
					return true;
				}
			}
			return false;
		};

		const armBgIdleTimer = (delayMs: number) => {
			bgIdleTimer = setTimeout(() => {
				bgIdleTimer = null;
				if (turnFinished || ac.signal.aborted || flushedMsgId !== undefined) return;
				if (!hasRunningBgCommands || !hasNonWhitespaceText || hasRunningForegroundTool()) return;
				const idleFor = Date.now() - lastActivityAt;
				if (idleFor < bgCommandIdleMs) {
					armBgIdleTimer(Math.max(20, bgCommandIdleMs - idleFor));
					return;
				}
				triggerPartialFlush();
			}, delayMs);
			bgIdleTimer.unref?.();
		};

		const scheduleBackgroundFlushChecks = (resetBgIdle: boolean) => {
			if (turnFinished || ac.signal.aborted) return;
			if (flushedMsgId !== undefined) {
				schedulePartialEdit();
				return;
			}
			if (!hasActiveTasks) {
				if (bgIdleTimer) {
					clearTimeout(bgIdleTimer);
					bgIdleTimer = null;
				}
				if (longRunningTimer) {
					clearTimeout(longRunningTimer);
					longRunningTimer = null;
				}
				return;
			}

			// 30s cap for long-running subagents/swarms/background commands
			if (!longRunningTimer) {
				longRunningTimer = setTimeout(() => {
					longRunningTimer = null;
					if (bgIdleTimer) {
						clearTimeout(bgIdleTimer);
						bgIdleTimer = null;
					}
					triggerPartialFlush();
				}, longRunningFlushMs);
				longRunningTimer.unref?.();
			}

			// Faster idle flush when a background command is running and response text is already complete
			if (hasRunningBgCommands && hasNonWhitespaceText && !hasRunningForegroundTool()) {
				if (resetBgIdle) {
					lastActivityAt = Date.now();
				}
				if (!bgIdleTimer) {
					armBgIdleTimer(bgCommandIdleMs);
				}
			}
		};

		deliverStoppedSnapshot = async (usage?: AcpPromptResult["usage"], steered = false) => {
			if (stoppedDelivered) return;
			stoppedDelivered = true;
			turnFinished = true;
			clearFlushTimers();
			heartbeat.stop();
			await Promise.all([
				flushState.inFlight?.catch(() => {}),
				draftStreamer.clearOnAbort(),
				clearGroupStatus(),
			]);
			if (steered && flushedMsgId === undefined && accumulatedText.trim().length < STEER_SNAPSHOT_MIN_CHARS) {
				await cleanupTurnArtifacts(
					ctx.api as unknown as Parameters<typeof cleanupTurnArtifacts>[0],
					chatId,
					userId,
				);
				return;
			}
			const built = buildTurnResponseMarkdown({
				stopReason: "cancelled",
				usage,
				stoppedByUser: true,
				steered,
				computeStructure: false,
			});
			if (flushedMsgId !== undefined) {
				await editRichMessage(ctx.api, chatId, flushedMsgId, built.markdown, {
					threadId,
					isFa,
					noCollapse: true,
					allowedRoots,
				}).catch(() => {});
				return;
			}
			await sendRichMessage(ctx.api, chatId, built.markdown, {
				draftId: claimDraftId(),
				threadId,
				replyMsgId: msg.message_id,
				isFa,
				noCollapse: true,
				allowedRoots,
			}).catch(() => {});
		};

		const maybeUpdateGroupStatus = () => {
			if (canUseDraft() || turnFinished || ac.signal.aborted || flushedMsgId !== undefined) return;
			if (groupStatusMsgId === undefined) return;
			if (groupStatusEditInFlight) {
				if (!groupStatusTimer) {
					groupStatusTimer = setTimeout(() => {
						groupStatusTimer = null;
						maybeUpdateGroupStatus();
					}, 250);
					groupStatusTimer.unref?.();
				}
				return;
			}
			const rlRemaining = getChatRateLimitRemainingMs(chatId);
			if (rlRemaining > 0) {
				if (!groupStatusTimer) {
					groupStatusTimer = setTimeout(() => {
						groupStatusTimer = null;
						maybeUpdateGroupStatus();
					}, rlRemaining + 250);
					groupStatusTimer.unref?.();
				}
				return;
			}
			const now = Date.now();
			const elapsed = now - lastGroupEditAt;
			if (elapsed < GROUP_STATUS_THROTTLE_MS) {
				if (!groupStatusTimer) {
					groupStatusTimer = setTimeout(() => {
						groupStatusTimer = null;
						maybeUpdateGroupStatus();
					}, Math.max(50, GROUP_STATUS_THROTTLE_MS - elapsed));
					groupStatusTimer.unref?.();
				}
				return;
			}
			if (groupStatusTimer) {
				clearTimeout(groupStatusTimer);
				groupStatusTimer = null;
			}
			const md = renderGroupProgressRichMarkdown({
				tools,
				steps: progress.getSteps(),
				tasks: progress.getTasks(),
				thoughtText: !isPrivate ? groupThoughtText : undefined,
				previousOutput: !isPrivate ? getGroupIntermediateOutput() : undefined,
				elapsedMs: now - turnStartedAt,
				swarmTitle: progress.getSwarmTitle(),
			});
			if (!md || md === lastGroupStatusMd) return;
			lastGroupEditAt = now;
			lastGroupStatusMd = md;
			const targetMsgId = groupStatusMsgId;
			groupStatusEditInFlight = editRichMessage(ctx.api, chatId, targetMsgId, md, {
				threadId,
				isFa,
				noCollapse: true,
				skipIfRateLimited: true,
			})
				.then((edited) => {
					if (
						edited &&
						typeof edited === "object" &&
						"message_id" in edited &&
						typeof edited.message_id === "number"
					) {
						if (turnFinished || ac.signal.aborted || flushedMsgId !== undefined) {
							void ctx.api.deleteMessage(chatId, edited.message_id).catch(() => {});
							return;
						}
						groupStatusMsgId = edited.message_id;
					}
				})
				.catch(() => {})
				.finally(() => {
					groupStatusEditInFlight = null;
				});
		};

		const onUpdate = (update: AcpSessionUpdate) => {
			if (ac.signal.aborted) return;

			switch (update.sessionUpdate) {
				case "agent_thought_chunk": {
					const chunk = update.content.text ?? "";
					if (!chunk) return;
					if (!isPrivate) {
						groupThoughtText = appendBoundedTail(
							groupThoughtText,
							chunk,
							GROUP_THOUGHT_MAX_CHARS,
						);
						if (accumulatedText.length === 0) {
							maybeUpdateGroupStatus();
						}
						break;
					}
					if (!canUseDraft() || accumulatedText.length > 0) return;
					const latest = extractLastNonEmptyLine(chunk);
					if (!latest) return;
					const preview = latest.length > 72 ? `${latest.slice(0, 69)}...` : latest;
					if (preview === lastThoughtPreview) return;
					const now = Date.now();
					if (lastThoughtUpdateAt > 0 && now - lastThoughtUpdateAt < THOUGHT_UPDATE_THROTTLE_MS) {
						return;
					}
					lastThoughtPreview = preview;
					lastThoughtUpdateAt = now;
					draftStreamer.setCustomThinking(preview);
					break;
				}
				case "plan": {
					if (progress.ingestPlan(update)) {
						if (canUseDraft()) {
							draftStreamer.updateSteps?.(progress.renderSteps());
						} else {
							maybeUpdateGroupStatus();
						}
					}
					break;
				}
				case "tool_call":
				case "tool_call_update": {
					const extractedQuestions = extractQuestionsFromToolUpdate(update);
					if (extractedQuestions) {
						if (
							deps.questions?.isQuestionHandled({
								chatId,
								threadId,
								sessionId: sessionId ?? undefined,
								toolCallId: update.toolCallId,
								questions: extractedQuestions,
							})
						) {
							break;
						}
						pendingQuestions = extractedQuestions;
						pendingQuestionToolCallId = update.toolCallId;
						break;
					}
					const disposition = progress.ingestToolUpdate(update);
					if (disposition.isStepTool) {
						if (disposition.stepsUpdated) {
							if (canUseDraft()) {
								draftStreamer.updateSteps?.(progress.renderSteps());
							} else {
								maybeUpdateGroupStatus();
							}
						}
						break;
					}
					if (disposition.tasksUpdated) {
						hasActiveTasks = progress.hasRunningTasks();
						hasRunningBgCommands = hasActiveTasks && progress.hasRunningBackgroundCommands();
						const activeNames = progress.getRunningTaskNames();
						const swarmTitle = progress.getSwarmTitle();
						if (canUseDraft()) {
							draftStreamer.updateTasks?.(
								progress.renderTasks(),
								hasActiveTasks,
								activeNames[0] ?? "",
								swarmTitle ?? "",
							);
						}
						setActiveTurnStatus(
							chatId,
							hasActiveTasks
								? swarmTitle
									? `${swarmTitle}: ${activeNames.join(", ") || "active"}`
									: `Waiting on ${activeNames.join(", ") || "subagent"}`
								: `${progress.getTasks().length} task(s) finished`,
							userId,
						);
						scheduleBackgroundFlushChecks(true);
					}
					if (disposition.hideFromToolList) {
						if (!canUseDraft()) maybeUpdateGroupStatus();
						break;
					}

					const id = update.toolCallId;
					const existingIdx = toolIndex.get(id);
					const existing = existingIdx !== undefined ? tools[existingIdx] : undefined;
					const now = Date.now();
					const status = mapToolStatus(update.status);
					const rawName = update.name ?? existing?.name ?? "tool";
					const title = disposition.suppressPreview
						? (disposition.safePreview ?? existing?.title ?? rawName)
						: (update.title ?? existing?.title ?? rawName);
					const preview = disposition.suppressPreview
						? (disposition.safePreview || existing?.preview || rawName)
						: summarizeArgs(update.args ?? update.rawInput) || existing?.preview || title;

					if (!existing) {
						if (
							!isPrivate &&
							accumulatedText.length > groupVisibleStartOffset &&
							NON_WHITESPACE_RE.test(accumulatedText.slice(groupVisibleStartOffset))
						) {
							groupToolAfterText = true;
							groupPendingBoundary = accumulatedText.length;
						}
						roundCounter += 1;
						toolIndex.set(id, tools.length);
						tools.push({
							id,
							round: roundCounter,
							name: rawName,
							badge: update.kind ?? "tool",
							title,
							preview,
							status,
							startTime: now,
							...(status !== "running" ? { endTime: now, durationMs: 0 } : {}),
						});
						toolVersion += 1;
					} else {
						if (
							existing.name === rawName &&
							existing.title === title &&
							existing.preview === preview &&
							existing.status === status
						) {
							break;
						}
						const endTime = status !== "running" ? (existing.endTime ?? now) : undefined;
						tools[existingIdx!] = {
							...existing,
							name: rawName,
							title,
							preview,
							status,
							endTime,
							durationMs: endTime !== undefined ? Math.max(0, endTime - existing.startTime) : undefined,
						};
						toolVersion += 1;
					}

					lastThoughtPreview = "";
					if (canUseDraft()) {
						draftStreamer.updateTools(tools.slice(), isFa);
					} else {
						maybeUpdateGroupStatus();
					}
					if (hasActiveTasks || flushedMsgId !== undefined) {
						scheduleBackgroundFlushChecks(true);
					}
					break;
				}
				case "agent_message_chunk": {
					const chunk = update.content.text ?? "";
					if (!chunk) return;
					if (!isPrivate && groupToolAfterText && NON_WHITESPACE_RE.test(chunk)) {
						const prevSegment = accumulatedText
							.slice(groupVisibleStartOffset, groupPendingBoundary)
							.trim();
						if (prevSegment) {
							groupIntermediateChunks.push(prevSegment);
						}
						groupVisibleStartOffset = groupPendingBoundary;
						groupToolAfterText = false;
					}
					accumulatedText += chunk;
					if (!hasNonWhitespaceText && NON_WHITESPACE_RE.test(chunk)) {
						hasNonWhitespaceText = true;
					}
					if (!isFa && PERSIAN_ARABIC_RE.test(chunk)) {
						isFa = true;
					}
					if (canUseDraft() && flushedMsgId === undefined) {
						draftStreamer.pushDelta(accumulatedText);
					}
					if (hasActiveTasks || flushedMsgId !== undefined) {
						scheduleBackgroundFlushChecks(true);
					}
					break;
				}
				case "session_info_update": {
					if (update.title) {
						currentRecord = { ...currentRecord, title: update.title };
						deps.store.updateSettings(key, deps.config.defaultCwd, { title: update.title });
					}
					break;
				}
				case "current_mode_update": {
					if (currentRecord.modeId === BYPASS_MODE_ID) {
						break;
					}
					currentRecord = { ...currentRecord, modeId: update.currentModeId };
					deps.store.updateSettings(key, deps.config.defaultCwd, {
						modeId: update.currentModeId,
					});
					break;
				}
				case "config_option_update": {
					const modelOpt = update.configOptions.find((o) => o.id === "model");
					const effortOpt = update.configOptions.find((o) => o.id === "thought_level");
					const savedEffort = currentRecord.thoughtLevel;
					const hasSavedNonNone = Boolean(
						savedEffort && savedEffort !== "none" && savedEffort !== "off",
					);
					const incomingEffort = effortOpt?.currentValue;
					const isDefaultOrNone =
						!incomingEffort ||
						incomingEffort === "none" ||
						incomingEffort === "off" ||
						incomingEffort === "default";
					const persistEffort = Boolean(effortOpt && !(hasSavedNonNone && isDefaultOrNone));
					if (modelOpt || persistEffort) {
						currentRecord = {
							...currentRecord,
							...(modelOpt ? { modelId: modelOpt.currentValue } : {}),
							...(persistEffort && effortOpt ? { thoughtLevel: effortOpt.currentValue } : {}),
						};
						deps.store.updateSettings(key, deps.config.defaultCwd, {
							...(modelOpt ? { modelId: modelOpt.currentValue } : {}),
							...(persistEffort && effortOpt ? { thoughtLevel: effortOpt.currentValue } : {}),
						});
					}
					break;
				}
				default:
					break;
			}
		};

		unsubscribe = deps.acp.onSessionUpdate(sessionId, onUpdate);
		const result = await deps.acp.prompt(sessionId, blocks, ac.signal);

		turnFinished = true;
		clearFlushTimers();
		draftStreamer.finalize?.();
		heartbeat.stop();
		await Promise.all([
			flushState.inFlight?.catch(() => {}),
			draftStreamer.waitForInFlight?.(),
			clearGroupStatus(),
		]);

		if (ac.signal.aborted) {
			if (ac.signal.reason === "user_stop") {
				await deliverStoppedSnapshot?.(result.usage);
			} else if (ac.signal.reason === "user_steer") {
				await deliverStoppedSnapshot?.(result.usage, true);
			}
			return;
		}

		progress.finalizeTurn();
		hasActiveTasks = progress.hasRunningTasks();
		hasRunningBgCommands = false;

		if (flushedMsgId !== undefined) {
			const { markdown: finalMarkdown } = buildTurnResponseMarkdown({
				stopReason: result.stopReason,
				usage: result.usage,
				finalizeTools: true,
				computeStructure: false,
			});
			if (finalMarkdown !== lastFlushedMarkdown) {
				const edited = await editRichMessage(ctx.api, chatId, flushedMsgId, finalMarkdown, {
					threadId,
					isFa,
					noCollapse: true,
					allowedRoots,
					retryOnRateLimit: true,
				}).catch(() => undefined);
				if (edited && typeof edited === "object" && "message_id" in edited && typeof edited.message_id === "number") {
					flushedMsgId = edited.message_id;
				}
			}
			const completedFooter = buildFooterTag(result.usage);
			const completedMd = completedFooter
				? `<aside>✓ **The agent completed**</aside>\n\n${completedFooter}`
				: "<aside>✓ **The agent completed**</aside>";
			await sendRichMessage(ctx.api, chatId, completedMd, {
				draftId: 0,
				threadId,
				replyMsgId: flushedMsgId,
				isFa,
				noCollapse: true,
				allowedRoots,
				retryOnRateLimit: true,
			}).catch(() => {});
			return;
		}

		if (
			pendingQuestions.length > 0 &&
			deps.questions &&
			!deps.questions.isQuestionHandled({
				chatId,
				threadId,
				sessionId,
				toolCallId: pendingQuestionToolCallId,
				questions: pendingQuestions,
			})
		) {
			const orderedTools = getToolListSnapshot(true);
			const progressSection = !isPrivate
				? renderTurnProgressMarkdown({
						steps: progress.getSteps(),
						tasks: progress.getTasks(),
						maxChars: 1400,
						collapsibleSteps: false,
						swarmTitle: progress.getSwarmTitle(),
					})
				: progress.renderFinal(1400);
			const introSource = !isPrivate
				? accumulatedText.slice(groupVisibleStartOffset)
				: accumulatedText;
			const introText = stripFallbackQuestionText(introSource, pendingQuestions);
			const intermediateOutput = !isPrivate ? getGroupIntermediateOutput() : "";
			const hasExtraBlocks =
				orderedTools.length > 0 ||
				Boolean(progressSection) ||
				(!isPrivate && (Boolean(groupThoughtText.trim()) || Boolean(intermediateOutput)));
			if (introText || hasExtraBlocks) {
				let introMd: string;
				if (!isPrivate) {
					const toolParts = renderToolsParts(orderedTools, 0, true);
					introMd = wrapGroupCollapsedOutput({
						body: introText ? enhanceReplyToRichMarkdown(introText, { isFa }) : "",
						thoughtText: groupThoughtText,
						intermediateOutput,
						progressMarkdown: progressSection,
						toolsMarkdown: toolParts ? `**${toolParts.summary}**\n\n${toolParts.body}` : "",
					});
				} else {
					introMd = introText ? enhanceReplyToRichMarkdown(introText, { isFa }) : "";
					if (progressSection) {
						introMd = introMd ? `${introMd}\n\n${progressSection}` : progressSection;
					}
					if (orderedTools.length > 0) {
						const toolSection = renderToolsDetailsSection(orderedTools, 0, true);
						introMd = introMd ? `${introMd}\n\n${toolSection}` : toolSection;
					}
				}
				await sendRichMessage(ctx.api, chatId, introMd, {
					draftId: claimDraftId(),
					threadId,
					replyMsgId: msg.message_id,
					isFa,
					noCollapse: true,
					allowedRoots,
				});
				await deps.questions.sendQuestionCard({
					chatId,
					threadId,
					replyMsgId: msg.message_id,
					isFa,
					sessionId,
					toolCallId: pendingQuestionToolCallId,
					questions: pendingQuestions,
				});
			} else {
				const handoffDraftId = claimDraftId();
				await deps.questions.sendQuestionCard({
					chatId,
					threadId,
					replyMsgId: msg.message_id,
					draftId: handoffDraftId && handoffDraftId > 0 ? handoffDraftId : undefined,
					isFa,
					sessionId,
					toolCallId: pendingQuestionToolCallId,
					questions: pendingQuestions,
				});
			}
			return;
		}

		const { markdown: finalMarkdown, hasAuthorStructure } = buildTurnResponseMarkdown({
			stopReason: result.stopReason,
			usage: result.usage,
			finalizeTools: true,
		});

		await sendRichMessage(ctx.api, chatId, finalMarkdown, {
			draftId: claimDraftId(),
			threadId,
			replyMsgId: msg.message_id,
			isFa,
			noCollapse: hasAuthorStructure ? true : undefined,
			allowedRoots,
			retryOnRateLimit: true,
		});
	} catch (err) {
		turnFinished = true;
		clearFlushTimers();
		heartbeat.stop();
		await Promise.all([
			flushState.inFlight?.catch(() => {}),
			draftStreamer.clearOnAbort(),
			clearGroupStatus(),
		]);
		if (ac.signal.aborted) {
			if (ac.signal.reason === "user_stop") {
				await deliverStoppedSnapshot?.();
			} else if (ac.signal.reason === "user_steer" && deliverStoppedSnapshot) {
				await deliverStoppedSnapshot(undefined, true);
			} else {
				await cleanupTurnArtifacts(
					ctx.api as unknown as Parameters<typeof cleanupTurnArtifacts>[0],
					chatId,
					userId,
				);
			}
			return;
		}
		const errText = cleanErrorMessage(err);
		console.error("[turn] error:", err);
		await sendRichMessage(ctx.api, chatId, formatErrorCard(errText), {
			draftId: claimDraftId(),
			threadId,
			replyMsgId: flushedMsgId ?? msg.message_id,
			noCollapse: true,
			retryOnRateLimit: true,
		}).catch(() => {});
	} finally {
		clearFlushTimers();
		unsubscribe?.();
		heartbeat.stop();
		if (sessionId) {
			deps.permissions.cancelForSession(sessionId);
		}
		unregisterActiveTurn(chatId, token, userId);
	}
}
