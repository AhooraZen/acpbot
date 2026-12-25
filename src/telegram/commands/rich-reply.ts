import type { Context } from "grammy";
import type { Message } from "grammy/types";
import { normalizeThreadId } from "../../store";
import {
	extractRichAndCopyButtonsAsInlineKeyboard,
	formatSmartTelegramMessage,
} from "../utils/formatter";
import { editRichMessage, sendRichMessage } from "../utils/typing";

export interface RichReplyOptions {
	isFa?: boolean;
	replyToCaller?: boolean;
	replyMsgId?: number;
	noCollapse?: boolean;
	other?: Record<string, unknown>;
}

function hasRawRichSend(api: Context["api"] | undefined): boolean {
	if (!api) return false;
	const raw = (api as unknown as { raw?: Record<string, unknown> }).raw;
	return typeof raw?.sendRichMessage === "function";
}

function hasRawRichEdit(api: Context["api"] | undefined): boolean {
	if (!api) return false;
	const raw = (api as unknown as { raw?: Record<string, unknown> }).raw;
	return typeof raw?.editMessageText === "function";
}

/**
 * Dispatches a non-collapsing RichMarkdown reply across Bot API 10.x (`sendRichMessage`)
 * and lightweight test/fallback contexts (`ctx.reply` with formatted HTML).
 */
export async function dispatchRichReply(
	ctx: Context,
	markdown: string,
	opts?: RichReplyOptions,
): Promise<Message.TextMessage | undefined> {
	const isFa = opts?.isFa ?? false;
	const noCollapse = opts?.noCollapse ?? true;
	const chatId = ctx.chat?.id;
	const threadId = normalizeThreadId(ctx.message) ?? normalizeThreadId(ctx.callbackQuery?.message);
	const replyMsgId =
		opts?.replyMsgId ?? (opts?.replyToCaller ? ctx.message?.message_id : undefined);

	if (chatId && ctx.api && (hasRawRichSend(ctx.api) || typeof ctx.reply !== "function")) {
		return sendRichMessage(ctx.api, chatId, markdown, {
			isFa,
			noCollapse,
			replyMsgId,
			threadId,
			other: opts?.other,
		});
	}

	const html = formatSmartTelegramMessage(markdown, { isFa, noCollapse });
	const {
		text: _ignoredText,
		rich_message: _ignoredRichMessage,
		...cleanOther
	} = opts?.other ?? {};
	const existingMarkup = cleanOther.reply_markup;
	const inlineRows = !existingMarkup
		? extractRichAndCopyButtonsAsInlineKeyboard(markdown, isFa)
		: [];

	const replyOptions: Record<string, unknown> = {
		parse_mode: "HTML",
		link_preview_options: { is_disabled: true },
		...(threadId !== undefined && threadId > 0 ? { message_thread_id: threadId } : {}),
		...(replyMsgId !== undefined && replyMsgId > 0
			? { reply_parameters: { message_id: replyMsgId, allow_sending_without_reply: true } }
			: {}),
		...cleanOther,
		...(inlineRows.length > 0 ? { reply_markup: { inline_keyboard: inlineRows } } : {}),
	};

	if (typeof ctx.reply === "function") {
		return (await ctx.reply(html, replyOptions as never)) as Message.TextMessage | undefined;
	}
	if (chatId && ctx.api && typeof ctx.api.sendMessage === "function") {
		return (await ctx.api.sendMessage(chatId, html, replyOptions as never)) as
			Message.TextMessage | undefined;
	}
	return undefined;
}

/**
 * Edits an existing menu card in-place using Bot API 10.x RichMarkdown (`editRichMessage`)
 * with clean HTML fallback and `noCollapse: true` by default.
 */
export async function dispatchRichEdit(
	ctx: Context,
	messageId: number,
	markdown: string,
	opts?: Omit<RichReplyOptions, "replyToCaller" | "replyMsgId">,
): Promise<unknown> {
	const isFa = opts?.isFa ?? false;
	const noCollapse = opts?.noCollapse ?? true;
	const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat.id;
	const threadId = normalizeThreadId(ctx.message) ?? normalizeThreadId(ctx.callbackQuery?.message);

	if (chatId && ctx.api && (hasRawRichEdit(ctx.api) || typeof ctx.editMessageText !== "function")) {
		return editRichMessage(ctx.api, chatId, messageId, markdown, {
			isFa,
			noCollapse,
			threadId,
			other: opts?.other,
		});
	}

	const html = formatSmartTelegramMessage(markdown, { isFa, noCollapse });
	const {
		text: _ignoredText,
		rich_message: _ignoredRichMessage,
		reply_parameters: _ignoredReplyParams,
		draft_id: _ignoredDraftId,
		message_thread_id: _ignoredThreadId,
		...cleanOther
	} = opts?.other ?? {};
	const existingMarkup = cleanOther.reply_markup;
	const inlineRows = !existingMarkup
		? extractRichAndCopyButtonsAsInlineKeyboard(markdown, isFa)
		: [];

	const editOptions: Record<string, unknown> = {
		parse_mode: "HTML",
		link_preview_options: { is_disabled: true },
		...cleanOther,
		...(inlineRows.length > 0 ? { reply_markup: { inline_keyboard: inlineRows } } : {}),
	};

	if (typeof ctx.editMessageText === "function") {
		return ctx.editMessageText(html, editOptions as never);
	}
	if (chatId && ctx.api && typeof ctx.api.editMessageText === "function") {
		return ctx.api.editMessageText(chatId, messageId, html, editOptions as never);
	}
	return undefined;
}
