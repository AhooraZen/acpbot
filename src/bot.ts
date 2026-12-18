import { sequentialize } from "@grammyjs/runner";
import { Bot } from "grammy";
import type { AcpClient } from "./acp/client";
import type { AppConfig } from "./config";
import { AlbumCollector } from "./handlers/album";
import {
	handleStatusCommand,
	handleStopCommand,
	handleUsageCommand,
	registerCommandsAndCallbacks,
} from "./handlers/commands";
import { PermissionBroker } from "./handlers/permissions";
import { QuestionBroker } from "./handlers/questions";
import { type BotDeps, runTurn } from "./handlers/turn";
import { TelegramMcpBridge } from "./mcp/telegram-bridge";
import { chatKey, type SessionStore } from "./store";
import {
	abortActiveTurn,
	cleanupTurnArtifacts,
	getActiveTurn,
	setChatAbortEpoch,
} from "./telegram/utils/active-turns";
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
	});
	mcpBridge.start();
	acp.onPermissionRequest((req) => permissions.handleRequest(req));

	const deps: BotDeps = { config, store, acp, permissions, mcpBridge, questions };

	const albums = new AlbumCollector((albumCtx, messages) =>
		runTurn(albumCtx, deps, { messages }),
	);

	// 1. Pre-sequentialize 0ms middleware: auth gate, native draft stop, /stop, permissions, and album batching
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
			const key = chatKey(stopChatId, stop.message_thread_id);
			const rec = store.getChatSession(key);
			setChatAbortEpoch(stopChatId, Date.now(), stopUserId);
			abortActiveTurn(stopChatId, "user_stop", stopUserId);
			if (rec?.sessionId) {
				acp.cancel(rec.sessionId);
				permissions.cancelForSession(rec.sessionId);
			}
			await cleanupTurnArtifacts(ctx.api as never, stopChatId, stopUserId, undefined, {
				skipDraftFlush: true,
			});
			return;
		}

		const userId = ctx.from?.id;
		if (!userId || !config.allowedUserIds.has(userId)) {
			if (ctx.callbackQuery) {
				await ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => {});
			}
			return;
		}

		if (ctx.callbackQuery?.data?.startsWith("perm:")) {
			await permissions.handleCallback(ctx);
			return;
		}
		if (ctx.callbackQuery?.data === "turn:stop") {
			await ctx.answerCallbackQuery({ text: "Stopping active turn..." }).catch(() => {});
			await handleStopCommand(ctx, deps);
			return;
		}

		const text = ctx.message?.text?.trim();
		if (text && /^\/stop(?:@\S+)?(?:\s|$)/i.test(text)) {
			await handleStopCommand(ctx, deps);
			return;
		}
		if (text && /^\/status(?:@\S+)?(?:\s|$)/i.test(text)) {
			await handleStatusCommand(ctx, deps);
			return;
		}
		if (text && /^\/usage(?:@\S+)?(?:\s|$)/i.test(text)) {
			await handleUsageCommand(ctx, deps);
			return;
		}

		if (ctx.message?.media_group_id && ctx.chat?.id) {
			const key = chatKey(ctx.chat.id, ctx.message.message_thread_id);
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
				ctx.message?.message_thread_id ?? ctx.callbackQuery?.message?.message_thread_id;
			return chatKey(chatId, threadId);
		}),
	);

	registerCommandsAndCallbacks(bot, deps);

	bot.catch((err) => {
		console.error("[bot] unhandled error:", cleanErrorMessage(err.error, 400));
	});

	return { bot, permissions, mcpBridge, albums };
}
