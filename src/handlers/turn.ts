import { existsSync } from "node:fs";
import type { Context } from "grammy";
import type { Message } from "grammy/types";
import type { AcpClient } from "../acp/client";
import { TELEGRAM_SYSTEM_PROMPT_APPEND } from "../acp/telegram-prompt";
import type { AcpPromptResult, AcpSessionUpdate } from "../acp/types";
import {
	renderGroupProgressRichMarkdown,
	TurnProgressTracker,
} from "../acp/turn-progress";
import { formatTokenCount, resolveContextUsage } from "../acp/usage";
import type { AppConfig } from "../config";
import type { TelegramMcpBridge } from "../mcp/telegram-bridge";
import { type ChatSessionRecord, chatKey, normalizeThreadId, type SessionStore } from "../store";
import {
	cleanupTurnArtifacts,
	registerActiveTurn,
	setActiveTurnStatus,
	unregisterActiveTurn,
} from "../telegram/utils/active-turns";
import { createLiveDraftStreamer } from "../telegram/utils/draft-streamer";

const PERSIAN_ARABIC_RE = /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
import {
	formatDurationShort,
	renderToolStatusTable,
	type ToolPipelineItem,
} from "../telegram/utils/formatter/cards";
import { escapeHtml } from "../telegram/utils/formatter/sanitizer";
import { enhanceReplyToRichMarkdown } from "../telegram/utils/rich-auto";
import { editRichMessage, sendRichMessage } from "../telegram/utils/rich-dispatch";
import { ChatActionHeartbeat } from "../telegram/utils/typing";
import { cleanErrorMessage } from "../utils/secret-redactor";
import { buildPromptFromMessages } from "./media";
import type { PermissionBroker } from "./permissions";
import {
	type AcpQuestionItem,
	extractQuestionsFromToolUpdate,
	type QuestionBroker,
	stripFallbackQuestionText,
} from "./questions";

export interface BotDeps {
	readonly config: AppConfig;
	readonly store: SessionStore;
	readonly acp: AcpClient;
	readonly permissions: PermissionBroker;
	readonly mcpBridge: TelegramMcpBridge;
	readonly questions?: QuestionBroker;
}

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
		const single = candidate.replace(/\s+/g, " ").trim();
		return single.length > 72 ? `${single.slice(0, 69)}...` : single;
	}
	return "";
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

	if (rec.modeId && cache?.modes?.currentModeId !== rec.modeId) {
		parallelOps.push(
			acp.setMode(sessionId, rec.modeId).catch((err) => {
				console.warn("[turn] failed to apply persisted mode:", err);
			}),
		);
	}
	if (rec.modelId) {
		const modelOpt = cache?.configOptions.find((o) => o.id === "model");
		const activeModel = modelOpt?.currentValue ?? cache?.models?.currentModelId;
		if (activeModel !== rec.modelId) {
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
	if (parallelOps.length > 0) {
		await Promise.all(parallelOps);
	}
	if (rec.thoughtLevel) {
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
): Promise<ActiveSessionHandle> {
	const key = chatKey(chatId, threadId);
	const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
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

	let sessionId: string | null = null;
	let unsubscribe: (() => void) | null = null;
	let groupStatusMsgId: number | undefined;
	let groupStatusInitPromise: Promise<void> | null = null;
	let groupStatusEditInFlight: Promise<void> | null = null;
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
	let deliverStoppedSnapshot: ((usage?: AcpPromptResult["usage"]) => Promise<void>) | null = null;

	const clearGroupStatus = async () => {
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
		const storedRec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
		const [session, blocks] = await Promise.all([
			ensureChatSession(deps, chatId, threadId),
			buildPromptFromMessages({
				api: ctx.api,
				config: deps.config,
				messages,
				cwd: storedRec.cwd,
				overrideText,
			}),
		]);
		sessionId = session.sessionId;
		deps.mcpBridge.registerTarget(key, {
			chatId,
			threadId,
			cwd: session.cwd,
			additionalDirs: session.record.additionalDirs,
			replyMsgId: msg.message_id,
		});
		deps.permissions.bindSession(sessionId, { chatId, threadId, userId });

		if (blocks.length === 0) {
			return;
		}

		const isPrivate = chatId > 0;
		const turnStartedAt = Date.now();
		const initialTextSample = blocks.find((b) => b.type === "text")?.text ?? "";
		let isFa = PERSIAN_ARABIC_RE.test(initialTextSample);

		if (isPrivate) {
			draftStreamer.startThinking(isFa);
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
						toolOrder.length > 0 ||
						progress.getSteps().length > 0 ||
						progress.getTasks().length > 0
					) {
						maybeUpdateGroupStatus();
					}
				})
				.catch(() => {});
		}

		let accumulatedText = "";
		let lastThoughtPreview = "";
		let pendingQuestions: AcpQuestionItem[] = [];
		let pendingQuestionToolCallId: string | undefined;
		const toolMap = new Map<string, ToolPipelineItem>();
		const toolOrder: string[] = [];
		let roundCounter = 0;
		let lastGroupEditAt = 0;
		const progress = new TurnProgressTracker(() => ({
			cache: sessionId ? deps.acp.getSessionCache(sessionId) : undefined,
			record: deps.store.getChatSession(key) ?? session.record,
		}));
		const allowedRoots = [session.cwd, ...session.record.additionalDirs];

		const getOrderedTools = (): ToolPipelineItem[] =>
			toolOrder.map((id) => toolMap.get(id)).filter((x): x is ToolPipelineItem => Boolean(x));

		const computeTurnTokens = (usage?: AcpPromptResult["usage"]): number =>
			usage?.totalTokens && usage.totalTokens > 0
				? usage.totalTokens
				: (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) + (usage?.thoughtTokens ?? 0);

		const buildFooterTag = (usage?: AcpPromptResult["usage"], prefix?: string): string => {
			const cache = sessionId ? deps.acp.getSessionCache(sessionId) : undefined;
			const modelName = formatModelWithEffort(cache, session.record.modelId);
			const turnTokens = computeTurnTokens(usage);
			const ctxUsage = cache?.usage ? resolveContextUsage(cache.usage) : undefined;
			const metaParts = [
				prefix,
				modelName,
				turnTokens > 0 ? `${formatTokenCount(turnTokens)} tok` : undefined,
				ctxUsage
					? ctxUsage.pct >= 80
						? `${ctxUsage.ratioText} (${ctxUsage.pctText}) · /compact`
						: `${ctxUsage.ratioText} (${ctxUsage.pctText})`
					: undefined,
			].filter((p): p is string => Boolean(p));
			return metaParts.length > 0 ? `<footer>${metaParts.map(escapeHtml).join(" · ")}</footer>` : "";
		};

		const buildStillRunningNotice = (): string => {
			const names = progress
				.getRunningTaskNames()
				.slice(0, 6)
				.map((n) => `\`${n.replace(/`/g, "")}\``);
			return names.length > 0
				? `> ⏳ **Still running:** ${names.join(", ")} — updates will edit this message.`
				: "> ⏳ **Background work still running** — updates will edit this message.";
		};

		const buildTurnResponseMarkdown = (opts?: {
			stopReason?: string;
			usage?: AcpPromptResult["usage"];
			stoppedByUser?: boolean;
			stillRunning?: boolean;
			finalizeTools?: boolean;
		}): { markdown: string; hasAuthorStructure: boolean; orderedTools: ToolPipelineItem[]; progressSection: string } => {
			const now = Date.now();
			const orderedTools = getOrderedTools().map((item) =>
				opts?.finalizeTools && item.status === "running"
					? {
							...item,
							status: "done" as const,
							endTime: now,
							durationMs: Math.max(0, now - item.startTime),
						}
					: item,
			);
			const rawReply = accumulatedText.trim();
			let markdown = rawReply
				? enhanceReplyToRichMarkdown(rawReply, { isFa })
				: opts?.stoppedByUser
					? "_Stopped before generating output._"
					: opts?.stillRunning
						? "_Working in the background…_"
						: opts?.stopReason === "cancelled"
							? "_Turn cancelled._"
							: "_Completed with no text output._";

			const progressSection = progress.renderFinal(1400);
			if (progressSection) {
				markdown = `${markdown}\n\n${progressSection}`;
			}

			const hasAuthorStructure =
				orderedTools.length > 0 ||
				Boolean(progressSection) ||
				Boolean(opts?.stillRunning) ||
				/<(?:details|aside|footer|tg-button-row|tg-collage|tg-slideshow|tg-map)[\s>]/i.test(
					markdown,
				) ||
				/^\s*#{1,6}\s+\S/m.test(markdown) ||
				/^\s*\|.+\|\s*$/m.test(markdown);

			const turnTokens = computeTurnTokens(opts?.usage);
			if (orderedTools.length > 0) {
				const tokenPart = turnTokens > 0 ? ` · ${formatTokenCount(turnTokens)} tok` : "";
				const totalDurMs = orderedTools.reduce((acc, it) => acc + (it.durationMs ?? 0), 0);
				const durPart = totalDurMs > 0 ? ` · ${formatDurationShort(totalDurMs, isFa)}` : "";
				const table = renderToolStatusTable(orderedTools, isFa);
				const toolSection = table
					? `<details><summary>Tools (${orderedTools.length})${durPart}${tokenPart}</summary>\n\n${table}\n</details>`
					: `<details><summary>Tools (${orderedTools.length})${durPart}${tokenPart}</summary>\n\n${orderedTools.map((t) => `- \`${t.name}\` (${t.status})`).join("\n")}\n</details>`;
				markdown = `${markdown}\n\n${toolSection}`;
			}

			if (opts?.stillRunning) {
				markdown = `${markdown.trimEnd()}\n\n${buildStillRunningNotice()}`;
			}

			const footerTag = buildFooterTag(opts?.usage, opts?.stoppedByUser ? "Stopped" : undefined);
			if (footerTag) {
				markdown = `${markdown.trimEnd()}\n\n${footerTag}`;
			}

			return { markdown, hasAuthorStructure, orderedTools, progressSection };
		};

		const flushOrEditPartial = async (stillRunning: boolean, usage?: AcpPromptResult["usage"]) => {
			if (turnFinished || ac.signal.aborted) return;
			const built = buildTurnResponseMarkdown({ stillRunning, usage });
			if (flushedMsgId !== undefined && built.markdown === lastFlushedMarkdown) return;
			lastFlushedMarkdown = built.markdown;
			lastPartialEditAt = Date.now();

			if (flushedMsgId === undefined) {
				draftStreamer.finalize?.();
				await draftStreamer.waitForInFlight?.();
				await clearGroupStatus();
				const sent = await sendRichMessage(ctx.api, chatId, built.markdown, {
					draftId: isPrivate ? draftStreamer.draftId : undefined,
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
			}).catch(() => undefined);
			if (edited && typeof edited === "object" && "message_id" in edited && typeof edited.message_id === "number") {
				flushedMsgId = edited.message_id;
			}
		};

		const triggerPartialFlush = () => {
			if (turnFinished || ac.signal.aborted) return;
			const run = async () => {
				await flushOrEditPartial(progress.hasRunningTasks());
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

		const hasRunningForegroundTool = (): boolean =>
			getOrderedTools().some(
				(t) =>
					t.status === "running" &&
					t.name !== "invoke_subagent" &&
					t.name !== "swarm" &&
					t.name !== "schedule" &&
					t.name !== "run_command",
			);

		const scheduleBackgroundFlushChecks = (resetBgIdle: boolean) => {
			if (turnFinished || ac.signal.aborted) return;
			if (flushedMsgId !== undefined) {
				schedulePartialEdit();
				return;
			}
			if (!progress.hasRunningTasks()) {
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
			if (
				progress.hasRunningBackgroundCommands() &&
				accumulatedText.trim().length > 0 &&
				!hasRunningForegroundTool()
			) {
				if (resetBgIdle && bgIdleTimer) {
					clearTimeout(bgIdleTimer);
					bgIdleTimer = null;
				}
				if (!bgIdleTimer) {
					bgIdleTimer = setTimeout(() => {
						bgIdleTimer = null;
						triggerPartialFlush();
					}, bgCommandIdleMs);
					bgIdleTimer.unref?.();
				}
			}
		};

		deliverStoppedSnapshot = async (usage?: AcpPromptResult["usage"]) => {
			if (stoppedDelivered) return;
			stoppedDelivered = true;
			turnFinished = true;
			clearFlushTimers();
			if (flushState.inFlight) {
				await flushState.inFlight.catch(() => {});
			}
			heartbeat.stop();
			await draftStreamer.clearOnAbort();
			await clearGroupStatus();
			const built = buildTurnResponseMarkdown({
				stopReason: "cancelled",
				usage,
				stoppedByUser: true,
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
				threadId,
				replyMsgId: msg.message_id,
				isFa,
				noCollapse: true,
				allowedRoots,
			}).catch(() => {});
		};

		const maybeUpdateGroupStatus = () => {
			if (isPrivate || turnFinished || ac.signal.aborted || flushedMsgId !== undefined) return;
			if (groupStatusMsgId === undefined || groupStatusEditInFlight) return;
			const now = Date.now();
			if (now - lastGroupEditAt < 1500) return;
			const md = renderGroupProgressRichMarkdown({
				tools: getOrderedTools(),
				steps: progress.getSteps(),
				tasks: progress.getTasks(),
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
					if (!chunk || accumulatedText.length > 0) return;
					const lines = chunk
						.split(/\r?\n/)
						.map((l) => l.trim())
						.filter(Boolean);
					const latest = lines[lines.length - 1];
					if (latest && latest !== lastThoughtPreview) {
						lastThoughtPreview = latest.length > 72 ? `${latest.slice(0, 69)}...` : latest;
						if (isPrivate) {
							draftStreamer.setCustomThinking(lastThoughtPreview);
						}
					}
					break;
				}
				case "plan": {
					if (progress.ingestPlan(update)) {
						if (isPrivate) {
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
							if (isPrivate) {
								draftStreamer.updateSteps?.(progress.renderSteps());
							} else {
								maybeUpdateGroupStatus();
							}
						}
						break;
					}
					if (disposition.tasksUpdated) {
						const hasRunning = progress.hasRunningTasks();
						const activeNames = progress.getRunningTaskNames();
						const swarmTitle = progress.getSwarmTitle();
						if (isPrivate) {
							draftStreamer.updateTasks?.(
								progress.renderTasks(),
								hasRunning,
								activeNames[0] ?? "",
								swarmTitle ?? "",
							);
						}
						setActiveTurnStatus(
							chatId,
							hasRunning
								? swarmTitle
									? `${swarmTitle}: ${activeNames.join(", ") || "active"}`
									: `Waiting on ${activeNames.join(", ") || "subagent"}`
								: `${progress.getTasks().length} task(s) finished`,
							userId,
						);
						scheduleBackgroundFlushChecks(true);
					}
					if (disposition.hideFromToolList) {
						if (!isPrivate) maybeUpdateGroupStatus();
						break;
					}

					const id = update.toolCallId;
					const existing = toolMap.get(id);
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
						roundCounter += 1;
						toolOrder.push(id);
						toolMap.set(id, {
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
					} else {
						const endTime = status !== "running" ? (existing.endTime ?? now) : undefined;
						toolMap.set(id, {
							...existing,
							name: rawName,
							title,
							preview,
							status,
							endTime,
							durationMs: endTime !== undefined ? Math.max(0, endTime - existing.startTime) : undefined,
						});
					}

					const ordered = getOrderedTools();
					if (isPrivate) {
						draftStreamer.updateTools(ordered, isFa);
					} else {
						maybeUpdateGroupStatus();
					}
					scheduleBackgroundFlushChecks(true);
					break;
				}
				case "agent_message_chunk": {
					const chunk = update.content.text ?? "";
					if (!chunk) return;
					accumulatedText += chunk;
					if (!isFa && PERSIAN_ARABIC_RE.test(chunk)) {
						isFa = true;
					}
					if (isPrivate && flushedMsgId === undefined) {
						draftStreamer.pushDelta(accumulatedText);
					}
					scheduleBackgroundFlushChecks(true);
					break;
				}
				case "session_info_update": {
					if (update.title) {
						deps.store.updateSettings(key, deps.config.defaultCwd, { title: update.title });
					}
					break;
				}
				case "current_mode_update": {
					deps.store.updateSettings(key, deps.config.defaultCwd, {
						modeId: update.currentModeId,
					});
					break;
				}
				case "config_option_update": {
					const modelOpt = update.configOptions.find((o) => o.id === "model");
					const effortOpt = update.configOptions.find((o) => o.id === "thought_level");
					const savedEffort = deps.store.getChatSession(key)?.thoughtLevel;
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
		if (flushState.inFlight) {
			await flushState.inFlight.catch(() => {});
		}
		draftStreamer.finalize?.();
		await draftStreamer.waitForInFlight?.();
		heartbeat.stop();

		if (ac.signal.aborted) {
			if (ac.signal.reason === "user_stop") {
				await deliverStoppedSnapshot?.(result.usage);
			}
			return;
		}

		progress.finalizeTurn();

		const {
			markdown: finalMarkdown,
			hasAuthorStructure,
			orderedTools,
			progressSection,
		} = buildTurnResponseMarkdown({
			stopReason: result.stopReason,
			usage: result.usage,
			finalizeTools: true,
		});

		await clearGroupStatus();

		if (flushedMsgId !== undefined) {
			const edited = await editRichMessage(ctx.api, chatId, flushedMsgId, finalMarkdown, {
				threadId,
				isFa,
				noCollapse: true,
				allowedRoots,
			}).catch(() => undefined);
			if (edited && typeof edited === "object" && "message_id" in edited && typeof edited.message_id === "number") {
				flushedMsgId = edited.message_id;
			}
			const completedFooter = buildFooterTag(result.usage);
			const completedMd = completedFooter
				? `> ✓ **The agent completed**\n\n${completedFooter}`
				: "> ✓ **The agent completed**";
			await sendRichMessage(ctx.api, chatId, completedMd, {
				threadId,
				replyMsgId: flushedMsgId,
				isFa,
				noCollapse: true,
				allowedRoots,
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
			const introText = stripFallbackQuestionText(accumulatedText, pendingQuestions);
			const hasExtraBlocks = orderedTools.length > 0 || Boolean(progressSection);
			if (introText || hasExtraBlocks) {
				let introMd = introText ? enhanceReplyToRichMarkdown(introText, { isFa }) : "";
				if (progressSection) {
					introMd = introMd ? `${introMd}\n\n${progressSection}` : progressSection;
				}
				if (orderedTools.length > 0) {
					const table = renderToolStatusTable(orderedTools, isFa);
					const toolSection = table
						? `<details><summary>Tools (${orderedTools.length})</summary>\n\n${table}\n</details>`
						: `<details><summary>Tools (${orderedTools.length})</summary>\n\n${orderedTools.map((t) => `- \`${t.name}\` (${t.status})`).join("\n")}\n</details>`;
					introMd = introMd ? `${introMd}\n\n${toolSection}` : toolSection;
				}
				await sendRichMessage(ctx.api, chatId, introMd, {
					draftId: isPrivate ? draftStreamer.draftId : undefined,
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
				await deps.questions.sendQuestionCard({
					chatId,
					threadId,
					replyMsgId: msg.message_id,
					draftId: isPrivate ? draftStreamer.draftId : undefined,
					isFa,
					sessionId,
					toolCallId: pendingQuestionToolCallId,
					questions: pendingQuestions,
				});
			}
			return;
		}

		await sendRichMessage(ctx.api, chatId, finalMarkdown, {
			draftId: isPrivate ? draftStreamer.draftId : undefined,
			threadId,
			replyMsgId: msg.message_id,
			isFa,
			noCollapse: hasAuthorStructure ? true : undefined,
			allowedRoots,
		});
	} catch (err) {
		turnFinished = true;
		clearFlushTimers();
		if (flushState.inFlight) {
			await flushState.inFlight.catch(() => {});
		}
		heartbeat.stop();
		await draftStreamer.clearOnAbort();
		await clearGroupStatus();
		if (ac.signal.aborted) {
			if (ac.signal.reason === "user_stop") {
				await deliverStoppedSnapshot?.();
			} else {
				await cleanupTurnArtifacts(ctx.api as never, chatId, userId);
			}
			return;
		}
		const errText = cleanErrorMessage(err);
		console.error("[turn] error:", err);
		await sendRichMessage(ctx.api, chatId, `**Error:** \`${errText}\``, {
			threadId,
			replyMsgId: msg.message_id,
			noCollapse: true,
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
