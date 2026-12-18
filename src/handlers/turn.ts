import { existsSync } from "node:fs";
import type { Context } from "grammy";
import type { Message } from "grammy/types";
import type { AcpClient } from "../acp/client";
import { TELEGRAM_SYSTEM_PROMPT_APPEND } from "../acp/telegram-prompt";
import type { AcpSessionUpdate } from "../acp/types";
import { renderGroupProgressLine, TurnProgressTracker } from "../acp/turn-progress";
import { formatTokenCount, resolveContextUsage } from "../acp/usage";
import type { AppConfig } from "../config";
import type { TelegramMcpBridge } from "../mcp/telegram-bridge";
import { type ChatSessionRecord, chatKey, type SessionStore } from "../store";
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
	renderSingleLineToolMarkdown,
	renderToolStatusTable,
	type ToolPipelineItem,
} from "../telegram/utils/formatter/cards";
import { escapeHtml } from "../telegram/utils/formatter/sanitizer";
import { enhanceReplyToRichMarkdown } from "../telegram/utils/rich-auto";
import { sendRichMessage } from "../telegram/utils/rich-dispatch";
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
	if (rec.modeId) {
		await acp.setMode(sessionId, rec.modeId).catch((err) => {
			console.warn("[turn] failed to apply persisted mode:", err);
		});
	}
	if (rec.modelId) {
		const cache = acp.getSessionCache(sessionId);
		const modelOpt = cache?.configOptions.find((o) => o.id === "model");
		const inConfigOpts = modelOpt?.options.some((o) => o.value === rec.modelId);
		if (inConfigOpts) {
			await acp.setConfigOption(sessionId, "model", rec.modelId).catch((err) => {
				console.warn("[turn] failed to apply persisted model config:", err);
			});
		} else {
			await acp.setModel(sessionId, rec.modelId).catch((err) => {
				console.warn("[turn] failed to apply persisted model:", err);
			});
		}
	}
	if (rec.thoughtLevel) {
		await applyThoughtLevelWithFallback(acp, sessionId, rec.thoughtLevel);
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

/** Execute one Antigravity turn for a Telegram message, album, or slash pass-through. */
export async function runTurn(
	ctx: Context,
	deps: BotDeps,
	options?: { readonly overrideText?: string; readonly messages?: readonly Message[] },
): Promise<void> {
	const primaryMsg = options?.messages?.[0] ?? ctx.message ?? ctx.editedMessage;
	const chatId = ctx.chat?.id;
	if (!primaryMsg || !chatId) return;

	const threadId = primaryMsg.message_thread_id;
	const key = chatKey(chatId, threadId);
	await enqueueChatTurn(key, () =>
		executeTurn(ctx, deps, primaryMsg, options?.messages ?? [primaryMsg], options?.overrideText),
	);
}

async function executeTurn(
	ctx: Context,
	deps: BotDeps,
	msg: Message,
	messages: readonly Message[],
	overrideText?: string,
): Promise<void> {
	const chatId = msg.chat.id;
	const threadId = msg.message_thread_id;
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
		throttleMs: 450,
	});

	let sessionId: string | null = null;
	let unsubscribe: (() => void) | null = null;
	let groupStatusMsgId: number | undefined;

	try {
		const session = await ensureChatSession(deps, chatId, threadId);
		sessionId = session.sessionId;
		deps.mcpBridge.registerTarget(key, {
			chatId,
			threadId,
			cwd: session.cwd,
			additionalDirs: session.record.additionalDirs,
			replyMsgId: msg.message_id,
		});
		deps.permissions.bindSession(sessionId, { chatId, threadId, userId });

		const blocks = await buildPromptFromMessages({
			api: ctx.api,
			config: deps.config,
			messages,
			cwd: session.cwd,
			overrideText,
		});
		if (blocks.length === 0) {
			return;
		}

		const isPrivate = chatId > 0;
		const initialTextSample = blocks.find((b) => b.type === "text")?.text ?? "";
		let isFa = PERSIAN_ARABIC_RE.test(initialTextSample);

		if (isPrivate) {
			draftStreamer.startThinking(isFa);
		} else {
			const sent = await ctx.api
				.sendMessage(chatId, "Thinking...", {
					...(threadId !== undefined ? { message_thread_id: threadId } : {}),
					reply_parameters: { message_id: msg.message_id },
				})
				.catch(() => undefined);
			groupStatusMsgId = sent?.message_id;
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

		const getOrderedTools = (): ToolPipelineItem[] =>
			toolOrder.map((id) => toolMap.get(id)).filter((x): x is ToolPipelineItem => Boolean(x));

		const maybeUpdateGroupStatus = () => {
			if (isPrivate || !groupStatusMsgId) return;
			const now = Date.now();
			if (now - lastGroupEditAt < 1800) return;
			lastGroupEditAt = now;
			const toolLine = renderSingleLineToolMarkdown(getOrderedTools(), isFa);
			const line = renderGroupProgressLine({
				toolSummary: toolLine,
				steps: progress.getSteps(),
				tasks: progress.getTasks(),
			});
			if (!line) return;
			const clipped = line.length > 3800 ? `${line.slice(0, 3797)}...` : line;
			void ctx.api
				.editMessageText(chatId, groupStatusMsgId, escapeHtml(clipped), { parse_mode: "HTML" })
				.catch(() => {});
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
						if (isPrivate) {
							draftStreamer.updateTasks?.(
								progress.renderTasks(),
								hasRunning,
								activeNames[0] ?? "",
							);
						}
						setActiveTurnStatus(
							chatId,
							hasRunning
								? `Waiting on ${activeNames.join(", ") || "subagent"}`
								: `${progress.getTasks().length} task(s) finished`,
							userId,
						);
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
					break;
				}
				case "agent_message_chunk": {
					const chunk = update.content.text ?? "";
					if (!chunk) return;
					accumulatedText += chunk;
					if (!isFa && PERSIAN_ARABIC_RE.test(chunk)) {
						isFa = true;
					}
					if (isPrivate) {
						draftStreamer.pushDelta(accumulatedText);
					}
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

		draftStreamer.finalize?.();
		await draftStreamer.waitForInFlight?.();
		heartbeat.stop();

		if (ac.signal.aborted) {
			return;
		}

		progress.finalizeTurn();

		const orderedTools = getOrderedTools().map((item) =>
			item.status === "running"
				? {
						...item,
						status: "done" as const,
						endTime: Date.now(),
						durationMs: Math.max(0, Date.now() - item.startTime),
					}
				: item,
		);

		const rawReply = accumulatedText.trim();
		let finalMarkdown = rawReply
			? enhanceReplyToRichMarkdown(rawReply, { isFa })
			: result.stopReason === "cancelled"
				? "_Turn cancelled._"
				: "_Completed with no text output._";

		const progressSection = progress.renderFinal(1400);
		if (progressSection) {
			finalMarkdown = `${finalMarkdown}\n\n${progressSection}`;
		}

		const hasAuthorStructure =
			orderedTools.length > 0 ||
			Boolean(progressSection) ||
			/<(?:details|aside|footer|tg-button-row|tg-collage|tg-slideshow|tg-map)[\s>]/i.test(
				finalMarkdown,
			) ||
			/^\s*#{1,6}\s+\S/m.test(finalMarkdown) ||
			/^\s*\|.+\|\s*$/m.test(finalMarkdown);

		const turnTokens =
			result.usage?.totalTokens && result.usage.totalTokens > 0
				? result.usage.totalTokens
				: (result.usage?.inputTokens ?? 0) +
					(result.usage?.outputTokens ?? 0) +
					(result.usage?.thoughtTokens ?? 0);

		if (orderedTools.length > 0) {
			const tokenPart = turnTokens > 0 ? ` · ${formatTokenCount(turnTokens)} tok` : "";
			const totalDurMs = orderedTools.reduce((acc, it) => acc + (it.durationMs ?? 0), 0);
			const durPart = totalDurMs > 0 ? ` · ${formatDurationShort(totalDurMs, isFa)}` : "";
			const table = renderToolStatusTable(orderedTools, isFa);
			const toolSection = table
				? `<details><summary>Tools (${orderedTools.length})${durPart}${tokenPart}</summary>\n\n${table}\n</details>`
				: `<details><summary>Tools (${orderedTools.length})${durPart}${tokenPart}</summary>\n\n${orderedTools.map((t) => `- \`${t.name}\` (${t.status})`).join("\n")}\n</details>`;
			finalMarkdown = `${finalMarkdown}\n\n${toolSection}`;
		}

		const cache = deps.acp.getSessionCache(sessionId);
		const modelOpt = cache?.configOptions.find((o) => o.id === "model");
		const modelName =
			modelOpt?.options.find((o) => o.value === modelOpt.currentValue)?.name ??
			cache?.models?.currentModelId ??
			session.record.modelId;
		const ctxUsage = cache?.usage ? resolveContextUsage(cache.usage) : undefined;
		const metaParts = [
			modelName,
			turnTokens > 0 ? `${formatTokenCount(turnTokens)} tok` : undefined,
			ctxUsage
				? ctxUsage.pct >= 80
					? `${ctxUsage.ratioText} (${ctxUsage.pctText}) · /compact`
					: `${ctxUsage.ratioText} (${ctxUsage.pctText})`
				: undefined,
		].filter((p): p is string => Boolean(p));
		if (metaParts.length > 0) {
			const metaText = metaParts.map(escapeHtml).join(" · ");
			const footerTag = `<footer>${metaText}</footer>`;
			// Locate the last <footer>...</footer> outside fenced and inline code blocks.
			const codeMaskRanges: Array<[number, number]> = [];
			for (const m of finalMarkdown.matchAll(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2(?=\n|$)/g)) {
				codeMaskRanges.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
			}
			for (const m of finalMarkdown.matchAll(/`[^`\r\n]+`/g)) {
				const start = m.index ?? 0;
				const end = start + m[0].length;
				if (!codeMaskRanges.some(([cs, ce]) => start >= cs && end <= ce)) {
					codeMaskRanges.push([start, end]);
				}
			}
			const isInsideCode = (pos: number): boolean =>
				codeMaskRanges.some(([cs, ce]) => pos >= cs && pos < ce);
			let lastFooterMatch: { start: number; end: number; inner: string } | undefined;
			for (const m of finalMarkdown.matchAll(/<footer\b[^>]*>([\s\S]*?)<\/footer>/gi)) {
				const start = m.index ?? 0;
				if (!isInsideCode(start)) {
					lastFooterMatch = { start, end: start + m[0].length, inner: (m[1] ?? "").trim() };
				}
			}
			if (lastFooterMatch) {
				const alreadyHasMeta =
					lastFooterMatch.inner.includes(metaText) ||
					(ctxUsage !== undefined && lastFooterMatch.inner.includes(ctxUsage.ratioText));
				if (!alreadyHasMeta) {
					const merged = lastFooterMatch.inner
						? `<footer>${lastFooterMatch.inner} · ${metaText}</footer>`
						: footerTag;
					finalMarkdown = `${finalMarkdown.slice(0, lastFooterMatch.start)}${merged}${finalMarkdown.slice(lastFooterMatch.end)}`;
				}
			} else {
				const trailingButtonsMatch = finalMarkdown.match(
					/(\n+(?:<tg-button-row\b[^>]*>[\s\S]*?<\/tg-button-row>\s*)+)$/,
				);
				if (trailingButtonsMatch) {
					const idx = finalMarkdown.length - trailingButtonsMatch[1]!.length;
					finalMarkdown = `${finalMarkdown.slice(0, idx)}\n\n${footerTag}\n\n${trailingButtonsMatch[1]!.trimStart()}`;
				} else {
					finalMarkdown = `${finalMarkdown}\n\n${footerTag}`;
				}
			}
		}

		if (groupStatusMsgId) {
			await ctx.api.deleteMessage(chatId, groupStatusMsgId).catch(() => {});
			groupStatusMsgId = undefined;
		}

		const allowedRoots = [session.cwd, ...session.record.additionalDirs];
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
		heartbeat.stop();
		await draftStreamer.clearOnAbort();
		if (groupStatusMsgId) {
			await ctx.api.deleteMessage(chatId, groupStatusMsgId).catch(() => {});
			groupStatusMsgId = undefined;
		}
		if (ac.signal.aborted) {
			if (ac.signal.reason !== "user_stop") {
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
		unsubscribe?.();
		heartbeat.stop();
		if (sessionId) {
			deps.permissions.cancelForSession(sessionId);
		}
		unregisterActiveTurn(chatId, token, userId);
	}
}
