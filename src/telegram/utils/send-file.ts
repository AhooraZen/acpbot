import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { type Api, InputFile } from "grammy";
import type {
	InputMediaAudio,
	InputMediaDocument,
	InputMediaPhoto,
	InputMediaVideo,
} from "grammy/types";
import { adjustSurrogateBoundary } from "./formatter/splitter";
import { isThreadRelatedError, sendChatActionSafe } from "./typing";
import { redactSensitiveSecrets } from "../../utils/secret-redactor";

export type TelegramMediaKind =
	| "photo"
	| "animation"
	| "video"
	| "voice"
	| "audio"
	| "document";

export interface SendLocalFileOptions {
	readonly chatId: number;
	readonly threadId?: number;
	readonly replyMsgId?: number;
	readonly cwd: string;
	readonly path: string;
	readonly caption?: string;
	readonly kind?: TelegramMediaKind | "auto";
	readonly fileName?: string;
	readonly spoiler?: boolean;
	readonly apiRoot?: string;
}

export interface SendLocalFileResult {
	readonly ok: boolean;
	readonly kind: TelegramMediaKind;
	readonly path: string;
	readonly fileName: string;
	readonly sizeBytes: number;
	readonly messageId?: number;
}

export interface SendMediaGroupOptions {
	readonly chatId: number;
	readonly threadId?: number;
	readonly replyMsgId?: number;
	readonly cwd: string;
	readonly files: readonly {
		readonly path: string;
		readonly caption?: string;
		readonly kind?: "photo" | "video" | "audio" | "document" | "auto";
		readonly spoiler?: boolean;
	}[];
	readonly apiRoot?: string;
}

const PHOTO_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".m4v"]);
const VOICE_EXTS = new Set([".ogg", ".opus"]);
const AUDIO_EXTS = new Set([".mp3", ".m4a", ".flac", ".wav", ".aac"]);

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const STANDARD_BOT_API_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const LOCAL_BOT_API_MAX_UPLOAD_BYTES = 2000 * 1024 * 1024;

function maxUploadBytesForRoot(apiRoot?: string): number {
	const isLocal = Boolean(apiRoot && !apiRoot.includes("api.telegram.org"));
	return isLocal ? LOCAL_BOT_API_MAX_UPLOAD_BYTES : STANDARD_BOT_API_MAX_UPLOAD_BYTES;
}

/** Expand a leading `~` or `~/` to the current user's home directory. */
export function expandHome(rawPath: string): string {
	if (rawPath === "~") return homedir();
	if (rawPath.startsWith("~/")) return join(homedir(), rawPath.slice(2));
	return rawPath;
}

function normalizeRawLocalPath(rawPath: string, cwd: string): string {
	let cleaned = rawPath.trim();
	if (cleaned.startsWith("file://localhost")) {
		cleaned = cleaned.slice("file://localhost".length);
	} else if (cleaned.startsWith("file://")) {
		cleaned = cleaned.slice("file://".length);
	}
	cleaned = expandHome(cleaned);
	if (!cleaned) {
		throw new Error("File path is empty");
	}
	return isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
}

function validateFileStats(
	fullPath: string,
	st: { isFile(): boolean; size: number },
	apiRoot?: string,
): { readonly fullPath: string; readonly sizeBytes: number } {
	if (!st.isFile()) {
		throw new Error(`Not a regular file: ${fullPath}`);
	}
	const maxBytes = maxUploadBytesForRoot(apiRoot);
	if (st.size > maxBytes) {
		throw new Error(
			`File too large for Telegram upload (${(st.size / (1024 * 1024)).toFixed(1)} MiB > ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB limit)`,
		);
	}
	return { fullPath, sizeBytes: st.size };
}

export function resolveFileOnDisk(
	rawPath: string,
	cwd: string,
	apiRoot?: string,
): { readonly fullPath: string; readonly sizeBytes: number } {
	const fullPath = normalizeRawLocalPath(rawPath, cwd);
	try {
		return validateFileStats(fullPath, statSync(fullPath), apiRoot);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			throw new Error(`File not found: ${fullPath}`);
		}
		throw err;
	}
}

export async function resolveFileOnDiskAsync(
	rawPath: string,
	cwd: string,
	apiRoot?: string,
): Promise<{ readonly fullPath: string; readonly sizeBytes: number }> {
	const fullPath = normalizeRawLocalPath(rawPath, cwd);
	try {
		return validateFileStats(fullPath, await stat(fullPath), apiRoot);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			throw new Error(`File not found: ${fullPath}`);
		}
		throw err;
	}
}

export function inferTelegramMediaKind(filePath: string, sizeBytes: number): TelegramMediaKind {
	const ext = extname(filePath).toLowerCase();
	if (PHOTO_EXTS.has(ext) && sizeBytes <= MAX_PHOTO_BYTES) return "photo";
	if (ext === ".gif") return "animation";
	if (VIDEO_EXTS.has(ext)) return "video";
	if (VOICE_EXTS.has(ext)) return "voice";
	if (AUDIO_EXTS.has(ext)) return "audio";
	return "document";
}

function clipCaption(raw?: string): string | undefined {
	if (!raw) return undefined;
	const redacted = redactSensitiveSecrets(raw).trim();
	if (!redacted) return undefined;
	if (redacted.length <= 1024) return redacted;
	const cut = adjustSurrogateBoundary(redacted, 1023);
	return `${redacted.slice(0, cut)}…`;
}

function chatActionForKind(kind: TelegramMediaKind) {
	switch (kind) {
		case "photo":
			return "upload_photo" as const;
		case "video":
		case "animation":
			return "upload_video" as const;
		case "voice":
			return "upload_voice" as const;
		default:
			return "upload_document" as const;
	}
}

function isMediaFallbackableError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return /PHOTO_INVALID_DIMENSIONS|PHOTO_SAVE_FILE_INVALID|IMAGE_PROCESS_FAILED|FILE_PARTS_INVALID|VOICE_MESSAGES_FORBIDDEN|AUDIO_|VIDEO_/i.test(
		msg,
	);
}

function normalizePositiveId(id: number | undefined): number | undefined {
	return typeof id === "number" && id > 0 ? id : undefined;
}

function buildDeliveryOptions(
	threadId: number | undefined,
	replyMsgId: number | undefined,
	caption?: string,
): Record<string, unknown> {
	return {
		...(caption ? { caption } : {}),
		...(threadId !== undefined ? { message_thread_id: threadId } : {}),
		...(replyMsgId !== undefined
			? {
					reply_parameters: {
						message_id: replyMsgId,
						allow_sending_without_reply: true,
					},
				}
			: {}),
	};
}

/** Send a local file to a Telegram chat with automatic kind inference and document fallback. */
export async function sendLocalFileToTelegram(
	api: Api,
	opts: SendLocalFileOptions,
): Promise<SendLocalFileResult> {
	const { fullPath, sizeBytes } = await resolveFileOnDiskAsync(opts.path, opts.cwd, opts.apiRoot);
	const fileName = opts.fileName?.trim() || basename(fullPath) || "file";
	const kind: TelegramMediaKind =
		opts.kind && opts.kind !== "auto"
			? opts.kind
			: inferTelegramMediaKind(fullPath, sizeBytes);
	const caption = clipCaption(opts.caption);
	const threadId = normalizePositiveId(opts.threadId);
	const replyMsgId = normalizePositiveId(opts.replyMsgId);

	// Fire upload chat action without blocking the file transfer RTT.
	void sendChatActionSafe(api, opts.chatId, chatActionForKind(kind), threadId);

	const dispatchWithThread = async (
		effectiveThreadId: number | undefined,
	): Promise<SendLocalFileResult> => {
		const baseOther = buildDeliveryOptions(effectiveThreadId, replyMsgId, caption);

		const sendAsDocument = async (): Promise<SendLocalFileResult> => {
			const msg = await api.sendDocument(
				opts.chatId,
				new InputFile(fullPath, fileName),
				baseOther as never,
			);
			return {
				ok: true,
				kind: "document",
				path: fullPath,
				fileName,
				sizeBytes,
				messageId: msg.message_id,
			};
		};

		try {
			if (kind === "photo") {
				const msg = await api.sendPhoto(opts.chatId, new InputFile(fullPath, fileName), {
					...baseOther,
					...(opts.spoiler ? { has_spoiler: true } : {}),
				} as never);
				return { ok: true, kind, path: fullPath, fileName, sizeBytes, messageId: msg.message_id };
			}
			if (kind === "animation") {
				const msg = await api.sendAnimation(opts.chatId, new InputFile(fullPath, fileName), {
					...baseOther,
					...(opts.spoiler ? { has_spoiler: true } : {}),
				} as never);
				return { ok: true, kind, path: fullPath, fileName, sizeBytes, messageId: msg.message_id };
			}
			if (kind === "video") {
				const msg = await api.sendVideo(opts.chatId, new InputFile(fullPath, fileName), {
					...baseOther,
					supports_streaming: true,
					...(opts.spoiler ? { has_spoiler: true } : {}),
				} as never);
				return { ok: true, kind, path: fullPath, fileName, sizeBytes, messageId: msg.message_id };
			}
			if (kind === "voice") {
				const msg = await api.sendVoice(
					opts.chatId,
					new InputFile(fullPath, fileName),
					baseOther as never,
				);
				return { ok: true, kind, path: fullPath, fileName, sizeBytes, messageId: msg.message_id };
			}
			if (kind === "audio") {
				const msg = await api.sendAudio(opts.chatId, new InputFile(fullPath, fileName), {
					...baseOther,
					title: fileName.replace(/\.[^.]+$/, ""),
				} as never);
				return { ok: true, kind, path: fullPath, fileName, sizeBytes, messageId: msg.message_id };
			}
			return await sendAsDocument();
		} catch (err) {
			if (effectiveThreadId !== undefined && isThreadRelatedError(err)) {
				return await dispatchWithThread(undefined);
			}
			if (kind === "voice") {
				try {
					const msg = await api.sendAudio(
						opts.chatId,
						new InputFile(fullPath, fileName),
						baseOther as never,
					);
					return {
						ok: true,
						kind: "audio",
						path: fullPath,
						fileName,
						sizeBytes,
						messageId: msg.message_id,
					};
				} catch {
					return await sendAsDocument();
				}
			}
			if (kind !== "document" && isMediaFallbackableError(err)) {
				return await sendAsDocument();
			}
			throw err;
		}
	};

	return dispatchWithThread(threadId);
}

/** Send 2-10 local files as a single Telegram album / media group. */
export async function sendMediaGroupToTelegram(
	api: Api,
	opts: SendMediaGroupOptions,
): Promise<{ readonly ok: boolean; readonly count: number; readonly messageIds: readonly number[] }> {
	if (opts.files.length < 2 || opts.files.length > 10) {
		throw new Error("sendMediaGroup requires between 2 and 10 files");
	}

	const resolved = await Promise.all(
		opts.files.map(async (item) => {
			const { fullPath, sizeBytes } = await resolveFileOnDiskAsync(
				item.path,
				opts.cwd,
				opts.apiRoot,
			);
			const fileName = basename(fullPath) || "file";
			const inferred = inferTelegramMediaKind(fullPath, sizeBytes);
			const rawKind =
				item.kind && item.kind !== "auto"
					? item.kind
					: inferred === "animation"
						? "video"
						: inferred === "voice"
							? "audio"
							: inferred;
			return {
				fullPath,
				fileName,
				caption: clipCaption(item.caption),
				kind: rawKind,
				spoiler: item.spoiler,
			};
		}),
	);

	// Telegram forbids mixing document or audio with photo/video in a media group.
	const allVisual = resolved.every((r) => r.kind === "photo" || r.kind === "video");
	const allAudio = resolved.every((r) => r.kind === "audio");

	const buildMediaPayload = ():
		| InputMediaAudio[]
		| InputMediaDocument[]
		| Array<InputMediaPhoto | InputMediaVideo> =>
		allVisual
			? resolved.map((r): InputMediaPhoto | InputMediaVideo => {
					const input = new InputFile(r.fullPath, r.fileName);
					return r.kind === "photo"
						? {
								type: "photo",
								media: input,
								...(r.caption ? { caption: r.caption } : {}),
								...(r.spoiler ? { has_spoiler: true } : {}),
							}
						: {
								type: "video",
								media: input,
								supports_streaming: true,
								...(r.caption ? { caption: r.caption } : {}),
								...(r.spoiler ? { has_spoiler: true } : {}),
							};
				})
			: allAudio
				? resolved.map((r): InputMediaAudio => ({
						type: "audio",
						media: new InputFile(r.fullPath, r.fileName),
						...(r.caption ? { caption: r.caption } : {}),
					}))
				: resolved.map((r): InputMediaDocument => ({
						type: "document",
						media: new InputFile(r.fullPath, r.fileName),
						...(r.caption ? { caption: r.caption } : {}),
					}));

	const threadId = normalizePositiveId(opts.threadId);
	const replyMsgId = normalizePositiveId(opts.replyMsgId);

	void sendChatActionSafe(
		api,
		opts.chatId,
		allVisual ? "upload_photo" : "upload_document",
		threadId,
	);

	let sent;
	try {
		sent = await api.sendMediaGroup(
			opts.chatId,
			buildMediaPayload(),
			buildDeliveryOptions(threadId, replyMsgId) as never,
		);
	} catch (err) {
		if (threadId !== undefined && isThreadRelatedError(err)) {
			sent = await api.sendMediaGroup(
				opts.chatId,
				buildMediaPayload(),
				buildDeliveryOptions(undefined, replyMsgId) as never,
			);
		} else {
			throw err;
		}
	}

	return {
		ok: true,
		count: sent.length,
		messageIds: sent.map((m) => m.message_id),
	};
}
