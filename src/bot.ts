import { sequentialize } from "@grammyjs/runner";
import { Bot } from "grammy";
import type { AcpClient } from "./acp/client";
import type { AppConfig } from "./config";
import { AlbumCollector } from "./handlers/album";
import {
	BUILTIN_BOT_COMMANDS,
	handleAccountCommand,
	handleContextCommand,
	handleEnvCommand,
	handleStatusCommand,
	handleSteerCommand,
	handleStopCommand,
	handleUsageCommand,
	hasPendingAccountInput,
	registerCommandsAndCallbacks,
} from "./handlers/commands";
import { PermissionBroker } from "./handlers/permissions";
import { QuestionBroker } from "./handlers/questions";
import { type BotDeps, runTurn } from "./handlers/turn";
import { TelegramMcpBridge } from "./mcp/telegram-bridge";
import { chatKey, normalizeThreadId, type SessionStore } from "./store";
import {
	abortActiveTurn,
	cleanupTurnArtifacts,
	getActiveTurn,
	setChatAbortEpoch,
} from "./telegram/utils/active-turns";
import { sendRichMessage } from "./telegram/utils/rich-dispatch";
import { cleanErrorMessage } from "./utils/secret-redactor";

export const ALLOWED_UPDATES = [
	"message",
	"callback_query",
	"edited_message",
	"stopped_message_generation",
] as const;

interface RawStopUpdate {
	stopped_message_generation?: {
		chat?: { id?: number };
		from?: { id?: number };
		message_thread_id?: number;
		draft_id?: number;
	};
}

export const GROUP_TRIGGER_PHRASES = ["acp"] as const;
const ADDRESSED_MEDIA_GROUP_TTL_MS = 2 * 60 * 1000;
const EMPTY_TRIGGER_COOLDOWN_MS = 10 * 1000;
const MAX_TRACKED_MEDIA_GROUPS = 500;
const DEFAULT_REPLY_FALLBACK_TEXT = "Please review and reply to this message";
const DEFAULT_FILE_FALLBACK_TEXT = "Please review and reply to this file";
const TRIGGER_BOUNDARY_RE = /^[\s\u200c\u200d.,!?؟،؛:\-_]+/;
const FAST_CMD_RE = /^\/([a-z]+)(?:@\S+)?(?:\s|$)/i;
const GROUP_CMD_RE = /^\/([^\s@]+)(?:@([^\s@]+))?/;

interface NormalizedTriggerPhrase {
	readonly raw: string;
	readonly lower: string;
	readonly len: number;
	readonly isLatin: boolean;
	readonly firstLowerCode: number;
	readonly firstUpperCode: number;
}

const MAX_GROUP_TRIGGERS = 5;
const MAX_TRIGGER_LEN = 32;

export function normalizeTriggerPhrases(input: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of input) {
		const trimmed = item.trim().replace(/^[@/]+/, "").trim();
		if (!trimmed || trimmed.length > MAX_TRIGGER_LEN) continue;
		const dedupeKey = trimmed.toLowerCase();
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		out.push(trimmed);
		if (out.length >= MAX_GROUP_TRIGGERS) break;
	}
	return out;
}

function compileTriggerPhrases(phrases: readonly string[]): NormalizedTriggerPhrase[] {
	return phrases.map((raw) => {
		const isLatin = /^[a-z]/i.test(raw);
		const lower = raw.toLowerCase();
		return {
			raw,
			lower,
			len: raw.length,
			isLatin,
			firstLowerCode: lower.charCodeAt(0),
			firstUpperCode: raw.toUpperCase().charCodeAt(0),
		};
	});
}

const DEFAULT_NORMALIZED_TRIGGERS = compileTriggerPhrases(GROUP_TRIGGER_PHRASES);

/** Match a leading group trigger word (case-insensitive, word/punctuation bounded) and strip it. */
export function matchAndStripPrefixTrigger(
	text: string,
	customPhrases?: readonly string[],
): {
	readonly matched: boolean;
	readonly stripped: string;
} {
	const trimmed = text.trim();
	if (!trimmed) return { matched: false, stripped: text };
	const compiled =
		customPhrases && customPhrases.length > 0
			? compileTriggerPhrases(customPhrases)
			: DEFAULT_NORMALIZED_TRIGGERS;
	const firstCode = trimmed.charCodeAt(0);
	for (const phrase of compiled) {
		if (trimmed.length < phrase.len) continue;
		if (phrase.isLatin) {
			if (firstCode !== phrase.firstLowerCode && firstCode !== phrase.firstUpperCode) continue;
			if (trimmed.slice(0, phrase.len).toLowerCase() !== phrase.lower) continue;
		} else if (!trimmed.startsWith(phrase.raw)) {
			continue;
		}
		if (trimmed.length === phrase.len) {
			return { matched: true, stripped: "" };
		}
		const after = trimmed.slice(phrase.len);
		const boundaryMatch = TRIGGER_BOUNDARY_RE.exec(after);
		if (boundaryMatch) {
			const stripped = after.slice(boundaryMatch[0].length).trim();
			return { matched: true, stripped };
		}
	}
	return { matched: false, stripped: text };
}

const groupBotMentionRegexCache = new Map<string, RegExp>();

function getGroupBotMentionRegex(username: string): RegExp {
	const key = username.toLowerCase();
	let cached = groupBotMentionRegexCache.get(key);
	if (!cached) {
		const escaped = username.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
		cached = new RegExp(`(?:^|(?<=\\W))@${escaped}\\b`, "gi");
		if (groupBotMentionRegexCache.size >= 32) groupBotMentionRegexCache.clear();
		groupBotMentionRegexCache.set(key, cached);
	}
	cached.lastIndex = 0;
	return cached;
}

function setBoundedExpiry<K>(map: Map<K, number>, key: K, expiresAt: number): void {
	if (map.size >= MAX_TRACKED_MEDIA_GROUPS && !map.has(key)) {
		const now = Date.now();
		for (const [k, exp] of map) {
			if (exp <= now) map.delete(k);
		}
		if (map.size >= MAX_TRACKED_MEDIA_GROUPS) {
			const oldest = map.keys().next().value;
			if (oldest !== undefined) map.delete(oldest);
		}
	}
	map.set(key, expiresAt);
}

/** Create configured Grammy bot with pre-sequentialize stop/permission/album routing. */
export function createAcpBot(config: AppConfig, store: SessionStore, acp: AcpClient): {
	bot: Bot;
	permissions: PermissionBroker;
	mcpBridge: TelegramMcpBridge;
	albums: AlbumCollector;
} {
	const bot = new Bot(config.telegramBotToken, {
		client: { apiRoot: config.telegramApiRoot },
	});
	const permissions = new PermissionBroker(acp, bot.api, config.allowedUserIds);
	const questions = new QuestionBroker(bot.api, config.allowedUserIds);
	const mcpBridge = new TelegramMcpBridge(bot.api, config.telegramApiRoot, {
		agyBin: config.agyBin,
		proxyUrl: config.acpProxyUrl,
		onSetGroupTrigger: ({ chatId, triggers, scope, reset, getOnly }) => {
			const resolvedScope: "chat" | "global" =
				scope === "global" || (scope === undefined && chatId > 0) ? "global" : "chat";
			const storeScope: "global" | number = resolvedScope === "global" ? "global" : chatId;
			if (getOnly) {
				const stored = store.getGroupTriggers(chatId);
				return {
					ok: true,
					scope: resolvedScope,
					triggers: stored ?? [...GROUP_TRIGGER_PHRASES],
					isDefault: stored === null,
				};
			}
			if (reset) {
				store.setGroupTriggers(storeScope, null);
				const effective = store.getGroupTriggers(chatId);
				return {
					ok: true,
					scope: resolvedScope,
					triggers: effective ?? [...GROUP_TRIGGER_PHRASES],
					isDefault: effective === null,
				};
			}
			const cleaned = normalizeTriggerPhrases(triggers ?? []);
			if (cleaned.length === 0) {
				throw new Error("Trigger cannot be empty (1-32 chars, up to 5 triggers).");
			}
			store.setGroupTriggers(storeScope, cleaned);
			return {
				ok: true,
				scope: resolvedScope,
				triggers: cleaned,
				isDefault: false,
			};
		},
	});
	mcpBridge.start();
	acp.onPermissionRequest((req) => permissions.handleRequest(req));

	const deps: BotDeps = { config, store, acp, permissions, mcpBridge, questions };

	const albums = new AlbumCollector((albumCtx, messages) =>
		runTurn(albumCtx, deps, { messages }),
	);
	const addressedMediaGroups = new Map<string, number>();
	const emptyTriggerCooldowns = new Map<number, number>();
	interface BotIdentity {
		readonly id: number;
		readonly username?: string;
		readonly usernameLower?: string;
	}
	let cachedMe: BotIdentity | null = null;
	let pendingMe: Promise<BotIdentity> | null = null;

	const getBotIdentitySync = (): BotIdentity | null => {
		const info = bot.botInfo;
		if (info) {
			if (!cachedMe || cachedMe.id !== info.id || cachedMe.username !== info.username) {
				cachedMe = {
					id: info.id,
					username: info.username,
					usernameLower: info.username?.toLowerCase(),
				};
			}
			return cachedMe;
		}
		return cachedMe;
	};

	const getBotIdentity = async (): Promise<BotIdentity> => {
		const sync = getBotIdentitySync();
		if (sync) return sync;
		if (!pendingMe) {
			pendingMe = bot.api
				.getMe()
				.then((me) => {
					if (!bot.botInfo) {
						bot.botInfo = me;
					}
					cachedMe = {
						id: me.id,
						username: me.username,
						usernameLower: me.username?.toLowerCase(),
					};
					return cachedMe;
				})
				.finally(() => {
					pendingMe = null;
				});
		}
		return pendingMe;
	};

	const sendBareTriggerHint = async (
		api: Bot["api"],
		userId: number,
		groupChatId: number,
		threadId: number | undefined,
		replyMsgId: number,
		activeTrigger: string,
	): Promise<void> => {
		const now = Date.now();
		const until = emptyTriggerCooldowns.get(userId);
		if (until && until > now) return;
		setBoundedExpiry(emptyTriggerCooldowns, userId, now + EMPTY_TRIGGER_COOLDOWN_MS);
		const hint = `Send a prompt after \`${activeTrigger}\`, reply to my message, or @mention me.`;
		await sendRichMessage(api, groupChatId, hint, {
			threadId,
			replyMsgId,
			noCollapse: true,
		}).catch(() => {});
	};

	// 1. Pre-sequentialize 0ms middleware: auth gate, group trigger gate, native draft stop, /stop, permissions, and album batching
	bot.use(async (ctx, next) => {
		const raw = ctx.update as unknown as RawStopUpdate;

		if (raw.stopped_message_generation) {
			const stop = raw.stopped_message_generation;
			const stopChatId = stop.chat?.id ?? ctx.chat?.id;
			const stopUserId =
				stop.from?.id ??
				ctx.from?.id ??
				(typeof stopChatId === "number" && stopChatId > 0 ? stopChatId : undefined);
			if (!stopChatId || !stopUserId || !config.allowedUserIds.has(stopUserId)) {
				return;
			}
			const active = getActiveTurn(stopChatId, stopUserId);
			if (
				typeof stop.draft_id === "number" &&
				stop.draft_id > 0 &&
				active?.activeDraftId !== undefined &&
				active.activeDraftId !== stop.draft_id
			) {
				return;
			}
			const rec =
				store.getChatSession(chatKey(stopChatId, stop.message_thread_id)) ??
				store.getChatSession(chatKey(stopChatId));
			setChatAbortEpoch(stopChatId, Date.now(), stopUserId);
			abortActiveTurn(stopChatId, "user_stop", stopUserId);
			if (rec?.sessionId) {
				acp.cancel(rec.sessionId);
				permissions.cancelForSession(rec.sessionId);
			}
			await cleanupTurnArtifacts(
				ctx.api as unknown as Parameters<typeof cleanupTurnArtifacts>[0],
				stopChatId,
				stopUserId,
				undefined,
				{ skipDraftFlush: true },
			);
			return;
		}

		const userId = ctx.from?.id;
		if (!userId || !config.allowedUserIds.has(userId)) {
			if (ctx.callbackQuery) {
				await ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => {});
			}
			return;
		}

		const cbQuery = ctx.callbackQuery;
		if (cbQuery) {
			const cbData = cbQuery.data;
			if (cbData) {
				if (cbData.startsWith("perm:")) {
					await permissions.handleCallback(ctx);
					return;
				}
				if (cbData === "turn:stop") {
					await ctx.answerCallbackQuery({ text: "Stopping active turn..." }).catch(() => {});
					await handleStopCommand(ctx, deps);
					return;
				}
			}
			await next();
			return;
		}

		const msg = ctx.message ?? ctx.editedMessage;
		const chatType = ctx.chat?.type;
		const isGroupChat = chatType === "group" || chatType === "supergroup";
		let cachedMsgTrimmed: string | undefined;

		if (isGroupChat && msg && ctx.chat?.id) {
			const groupChatId = ctx.chat.id;
			const threadId = normalizeThreadId(msg);
			const me = getBotIdentitySync() ?? (await getBotIdentity());
			const mediaGroupId =
				"media_group_id" in msg && msg.media_group_id ? String(msg.media_group_id) : undefined;
			const groupKey = mediaGroupId ? `${groupChatId}:${mediaGroupId}` : undefined;
			const rawContent =
				("text" in msg && typeof msg.text === "string" ? msg.text : undefined) ??
				("caption" in msg && typeof msg.caption === "string" ? msg.caption : undefined) ??
				"";
			const trimmedContent = rawContent.trim();

			let addressed = false;
			if (groupKey) {
				const exp = addressedMediaGroups.get(groupKey);
				if (exp && exp > Date.now()) {
					addressed = true;
				}
			}

			const replyTo = msg.reply_to_message;
			const isForumTopicRootReply = Boolean(
				replyTo &&
					(("forum_topic_created" in replyTo && replyTo.forum_topic_created) ||
						(threadId !== undefined && replyTo.message_id === threadId)),
			);
			// Direct reply to THIS bot only (never indirect chains through another/unauthorized user).
			if (!addressed && !isForumTopicRootReply && replyTo?.from?.is_bot && replyTo.from.id === me.id) {
				addressed = true;
				if (groupKey) {
					setBoundedExpiry(addressedMediaGroups, groupKey, Date.now() + ADDRESSED_MEDIA_GROUP_TTL_MS);
				}
			}

			// Allow exact user with a live pending /account login/alias/import prompt to reply directly in groups.
			if (!addressed && hasPendingAccountInput(groupChatId, threadId, userId)) {
				const isOtherBotCmd =
					trimmedContent.charCodeAt(0) === 47 &&
					(() => {
						const targetBot = GROUP_CMD_RE.exec(trimmedContent)?.[2]?.toLowerCase();
						return Boolean(targetBot && me.usernameLower && targetBot !== me.usernameLower);
					})();
				if (!isOtherBotCmd) {
					addressed = true;
				}
			}

			if (!addressed && trimmedContent.charCodeAt(0) === 47) {
				const cmdMatch = GROUP_CMD_RE.exec(trimmedContent);
				const cmdName = cmdMatch?.[1]?.toLowerCase() ?? "";
				const targetBot = cmdMatch?.[2]?.toLowerCase();
				if (targetBot && me.usernameLower && targetBot !== me.usernameLower) {
					return;
				}
				const addressedByMention = Boolean(
					targetBot && me.usernameLower && targetBot === me.usernameLower,
				);
				if (addressedByMention || BUILTIN_BOT_COMMANDS.has(cmdName)) {
					addressed = true;
					if (groupKey) {
						setBoundedExpiry(addressedMediaGroups, groupKey, Date.now() + ADDRESSED_MEDIA_GROUP_TTL_MS);
					}
				} else {
					return;
				}
			}

			const activeTriggers = store.getGroupTriggers(groupChatId) ?? GROUP_TRIGGER_PHRASES;
			if (!addressed && trimmedContent) {
				const prefixMatch = matchAndStripPrefixTrigger(trimmedContent, activeTriggers);
				if (prefixMatch.matched) {
					if (!prefixMatch.stripped && !replyTo) {
						await sendBareTriggerHint(
							ctx.api,
							userId,
							groupChatId,
							threadId,
							msg.message_id,
							activeTriggers[0] ?? GROUP_TRIGGER_PHRASES[0],
						);
						return;
					}
					if ("text" in msg && typeof msg.text === "string") {
						msg.text = prefixMatch.stripped || DEFAULT_REPLY_FALLBACK_TEXT;
					} else if ("caption" in msg && typeof msg.caption === "string") {
						msg.caption = prefixMatch.stripped || DEFAULT_FILE_FALLBACK_TEXT;
					}
					addressed = true;
					if (groupKey) {
						setBoundedExpiry(addressedMediaGroups, groupKey, Date.now() + ADDRESSED_MEDIA_GROUP_TTL_MS);
					}
				}
			}

			if (!addressed && me.username && trimmedContent.includes("@")) {
				const mentionRegex = getGroupBotMentionRegex(me.username);
				if (mentionRegex.test(trimmedContent)) {
					mentionRegex.lastIndex = 0;
					const strippedMention = trimmedContent.replace(mentionRegex, "").trim();
					if (!strippedMention && !replyTo) {
						await sendBareTriggerHint(
							ctx.api,
							userId,
							groupChatId,
							threadId,
							msg.message_id,
							activeTriggers[0] ?? GROUP_TRIGGER_PHRASES[0],
						);
						return;
					}
					if ("text" in msg && typeof msg.text === "string") {
						msg.text = strippedMention || DEFAULT_REPLY_FALLBACK_TEXT;
					} else if ("caption" in msg && typeof msg.caption === "string") {
						msg.caption = strippedMention || DEFAULT_FILE_FALLBACK_TEXT;
					}
					addressed = true;
					if (groupKey) {
						setBoundedExpiry(addressedMediaGroups, groupKey, Date.now() + ADDRESSED_MEDIA_GROUP_TTL_MS);
					}
				}
			}

			if (!addressed) {
				return;
			}
			if (msg === ctx.message) {
				if (typeof msg.text === "string") {
					cachedMsgTrimmed = msg.text.trim();
				} else if (typeof msg.caption === "string") {
					cachedMsgTrimmed = msg.caption.trim();
				}
			}
		}

		const text = cachedMsgTrimmed ?? (ctx.message?.text ?? ctx.message?.caption)?.trim();
		if (text && text.charCodeAt(0) === 47) {
			const cmd = FAST_CMD_RE.exec(text)?.[1]?.toLowerCase();
			if (cmd === "stop") {
				await handleStopCommand(ctx, deps);
				return;
			}
			if (cmd === "status") {
				await handleStatusCommand(ctx, deps);
				return;
			}
			if (cmd === "usage") {
				await handleUsageCommand(ctx, deps);
				return;
			}
			if (cmd === "context" || cmd === "ctx") {
				await handleContextCommand(ctx, deps);
				return;
			}
			if (cmd === "env") {
				await handleEnvCommand(ctx, deps);
				return;
			}
			if ((cmd === "account" || cmd === "accounts" || cmd === "acc") && !text.includes(" ")) {
				await handleAccountCommand(ctx, deps);
				return;
			}
			if (cmd === "steer" || cmd === "s") {
				await handleSteerCommand(ctx, deps);
				return;
			}
		}

		if (ctx.message?.media_group_id && ctx.chat?.id) {
			const key = chatKey(ctx.chat.id, normalizeThreadId(ctx.message));
			if (albums.push(ctx, key)) {
				return;
			}
		}

		await next();
	});

	// 2. Per-chat/topic sequentialization for turns and settings menus
	bot.use(
		sequentialize((ctx) => {
			const chatId = ctx.chat?.id;
			if (!chatId) return undefined;
			const threadId =
				normalizeThreadId(ctx.message) ?? normalizeThreadId(ctx.callbackQuery?.message);
			return chatKey(chatId, threadId);
		}),
	);

	registerCommandsAndCallbacks(bot, deps);

	bot.catch((err) => {
		console.error("[bot] unhandled error:", cleanErrorMessage(err.error, 400));
	});

	return { bot, permissions, mcpBridge, albums };
}
