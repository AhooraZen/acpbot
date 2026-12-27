import { mkdir } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { Api } from "grammy";
import type { Message } from "grammy/types";
import type { AcpContentBlock } from "../acp/types";
import type { AppConfig } from "../config";
import { formatReplyContextPrefix } from "../telegram/utils/quote";

const MAX_INLINE_TEXT_BYTES = 512 * 1024;
const MAX_INLINE_MEDIA_BYTES = 15 * 1024 * 1024;
const STANDARD_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const LOCAL_MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const MAX_CONCURRENT_MEDIA_ITEMS = 4;

const utf8Decoder = new TextDecoder();
let uploadSeq = 0;

const TEXT_EXTENSIONS = new Set([
	".txt",
	".md",
	".markdown",
	".json",
	".jsonc",
	".yaml",
	".yml",
	".toml",
	".xml",
	".csv",
	".tsv",
	".ts",
	".tsx",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".py",
	".rs",
	".go",
	".java",
	".kt",
	".c",
	".cc",
	".cpp",
	".h",
	".hpp",
	".sh",
	".bash",
	".zsh",
	".sql",
	".html",
	".css",
	".scss",
	".env",
	".ini",
	".conf",
	".log",
	".diff",
	".patch",
]);

function isTextDocument(fileName: string, mimeType?: string): boolean {
	if (mimeType) {
		if (
			mimeType.startsWith("text/") ||
			mimeType === "application/json" ||
			mimeType === "application/xml" ||
			mimeType === "application/javascript" ||
			mimeType === "application/typescript" ||
			mimeType === "application/x-yaml"
		) {
			return true;
		}
	}
	const dot = fileName.lastIndexOf(".");
	const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : "";
	return TEXT_EXTENSIONS.has(ext);
}

function sanitizeFileName(rawName: string): string {
	const base = basename(rawName || "file").replace(/[^A-Za-z0-9._-]/g, "_");
	return base || "file";
}

function toBase64ZeroCopy(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function createUploadDirEnsurer(cwd: string): () => Promise<string> {
	const uploadDir = join(cwd, ".acpbot-uploads");
	let pending: Promise<string> | null = null;
	return () => {
		if (!pending) {
			pending = mkdir(uploadDir, { recursive: true }).then(() => uploadDir);
		}
		return pending;
	};
}

async function saveUploadFile(
	ensureUploadDir: () => Promise<string>,
	fileName: string,
	bytes: Uint8Array,
): Promise<string> {
	const uploadDir = await ensureUploadDir();
	uploadSeq = (uploadSeq + 1) & 0xffff;
	const savedPath = join(uploadDir, `${Date.now()}-${uploadSeq}-${sanitizeFileName(fileName)}`);
	await Bun.write(savedPath, bytes);
	return savedPath;
}

function formatBytesShort(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${bytes} B`;
}

async function downloadTelegramFile(
	api: Api,
	config: AppConfig,
	fileId: string,
): Promise<{ bytes: Uint8Array; filePath: string }> {
	const isLocal = !config.telegramApiRoot.includes("api.telegram.org");
	const maxBytes = isLocal ? LOCAL_MAX_DOWNLOAD_BYTES : STANDARD_MAX_DOWNLOAD_BYTES;
	const file = await api.getFile(fileId);
	if (!file.file_path) {
		throw new Error("Telegram getFile returned no file_path");
	}
	if (typeof file.file_size === "number" && file.file_size > maxBytes) {
		throw new Error(`File exceeds ${formatBytesShort(maxBytes)} download limit`);
	}
	if (isAbsolute(file.file_path)) {
		const localFile = Bun.file(file.file_path);
		if (await localFile.exists()) {
			if (localFile.size > maxBytes) {
				throw new Error(`File exceeds ${formatBytesShort(maxBytes)} download limit`);
			}
			const bytes = await localFile.bytes();
			if (bytes.byteLength > maxBytes) {
				throw new Error(`File exceeds ${formatBytesShort(maxBytes)} download limit`);
			}
			return { bytes, filePath: file.file_path };
		}
	}
	const url = `${config.telegramApiRoot}/file/bot${config.telegramBotToken}/${file.file_path}`;
	const resp = await fetch(url, { signal: AbortSignal.timeout(30_000) });
	if (!resp.ok) {
		throw new Error(`Telegram file download failed: HTTP ${resp.status}`);
	}
	const contentLength = Number(resp.headers.get("content-length"));
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		await resp.body?.cancel();
		throw new Error(`File exceeds ${formatBytesShort(maxBytes)} download limit`);
	}
	const bytes = await resp.bytes();
	if (bytes.byteLength > maxBytes) {
		throw new Error(`File exceeds ${formatBytesShort(maxBytes)} download limit`);
	}
	return { bytes, filePath: file.file_path };
}

function hasAnyMedia(msg: Message): boolean {
	return Boolean(
		(msg.photo && msg.photo.length > 0) ||
			msg.voice ||
			msg.audio ||
			msg.document ||
			msg.video ||
			msg.video_note ||
			msg.animation ||
			msg.sticker,
	);
}

async function extractAttachmentsFromSingleMessage(params: {
	api: Api;
	config: AppConfig;
	msg: Message;
	ensureUploadDir: () => Promise<string>;
	blocks: AcpContentBlock[];
	notes: string[];
	sourceLabel?: string;
}): Promise<void> {
	const { api, config, msg, ensureUploadDir, blocks, notes, sourceLabel } = params;
	const prefix = sourceLabel ? `${sourceLabel} ` : "";

	const tryDownload = async (fileId: string, label: string) => {
		try {
			return await downloadTelegramFile(api, config, fileId);
		} catch (err) {
			const msgText = err instanceof Error ? err.message : String(err);
			notes.push(`[${prefix}${label} could not be downloaded: ${msgText}]`);
			return null;
		}
	};

	if (msg.photo && msg.photo.length > 0) {
		const best = msg.photo[msg.photo.length - 1];
		if (best) {
			const downloaded = await tryDownload(best.file_id, "Photo");
			if (downloaded) {
				const savePromise = saveUploadFile(
					ensureUploadDir,
					`photo-${best.file_unique_id}.jpg`,
					downloaded.bytes,
				);
				if (downloaded.bytes.byteLength <= MAX_INLINE_MEDIA_BYTES) {
					blocks.push({
						type: "image",
						data: toBase64ZeroCopy(downloaded.bytes),
						mimeType: "image/jpeg",
					});
				}
				const savedPath = await savePromise;
				notes.push(
					`[${prefix}Attached photo saved at: ${savedPath} (${best.width}x${best.height}, ${formatBytesShort(downloaded.bytes.byteLength)})]`,
				);
			}
		}
	}

	if (msg.voice) {
		const downloaded = await tryDownload(msg.voice.file_id, "Voice message");
		if (downloaded) {
			const mime = msg.voice.mime_type || "audio/ogg";
			const savePromise = saveUploadFile(
				ensureUploadDir,
				`voice-${msg.voice.file_unique_id}.ogg`,
				downloaded.bytes,
			);
			if (downloaded.bytes.byteLength <= MAX_INLINE_MEDIA_BYTES) {
				blocks.push({
					type: "audio",
					data: toBase64ZeroCopy(downloaded.bytes),
					mimeType: mime,
				});
			}
			const savedPath = await savePromise;
			notes.push(
				`[${prefix}Attached voice note saved at: ${savedPath} (${msg.voice.duration}s, ${formatBytesShort(downloaded.bytes.byteLength)}, ${mime})]`,
			);
		}
	}

	if (msg.audio) {
		const downloaded = await tryDownload(msg.audio.file_id, "Audio");
		if (downloaded) {
			const mime = msg.audio.mime_type || "audio/mpeg";
			const name = msg.audio.file_name || `${msg.audio.title || "audio"}.mp3`;
			const savePromise = saveUploadFile(ensureUploadDir, name, downloaded.bytes);
			if (downloaded.bytes.byteLength <= MAX_INLINE_MEDIA_BYTES) {
				blocks.push({
					type: "audio",
					data: toBase64ZeroCopy(downloaded.bytes),
					mimeType: mime,
				});
			}
			const savedPath = await savePromise;
			const meta = [msg.audio.performer, msg.audio.title].filter(Boolean).join(" - ");
			notes.push(
				`[${prefix}Attached audio saved at: ${savedPath}${meta ? ` (${meta})` : ""} (${msg.audio.duration}s, ${formatBytesShort(downloaded.bytes.byteLength)}, ${mime})]`,
			);
		}
	}

	if (msg.document) {
		const doc = msg.document;
		const safeName = sanitizeFileName(doc.file_name ?? "attachment");
		const mime = doc.mime_type || "application/octet-stream";
		const downloaded = await tryDownload(doc.file_id, `Document ${safeName}`);
		if (downloaded) {
			const savePromise = saveUploadFile(ensureUploadDir, safeName, downloaded.bytes);
			const inlineImage =
				mime.startsWith("image/") && downloaded.bytes.byteLength <= MAX_INLINE_MEDIA_BYTES;
			const inlineAudio =
				!inlineImage &&
				mime.startsWith("audio/") &&
				downloaded.bytes.byteLength <= MAX_INLINE_MEDIA_BYTES;
			const inlineText =
				!inlineImage &&
				!inlineAudio &&
				isTextDocument(safeName, mime) &&
				downloaded.bytes.byteLength <= MAX_INLINE_TEXT_BYTES;

			const inlineBase64 =
				inlineImage || inlineAudio ? toBase64ZeroCopy(downloaded.bytes) : undefined;
			const inlineDecoded = inlineText ? utf8Decoder.decode(downloaded.bytes) : undefined;
			const savedPath = await savePromise;

			if (inlineImage && inlineBase64 !== undefined) {
				blocks.push({ type: "image", data: inlineBase64, mimeType: mime });
			} else if (inlineAudio && inlineBase64 !== undefined) {
				blocks.push({ type: "audio", data: inlineBase64, mimeType: mime });
			} else if (inlineText && inlineDecoded !== undefined) {
				blocks.push({
					type: "resource",
					resource: {
						uri: `file://${savedPath}`,
						mimeType: mime,
						text: inlineDecoded,
					},
				});
			}
			notes.push(
				`[${prefix}Attached file saved at: ${savedPath} (${formatBytesShort(downloaded.bytes.byteLength)}, ${mime})]`,
			);
		}
	}

	if (msg.video) {
		const v = msg.video;
		const mime = v.mime_type || "video/mp4";
		const name = v.file_name || `video-${v.file_unique_id}.mp4`;
		const downloaded = await tryDownload(v.file_id, "Video");
		if (downloaded) {
			const savedPath = await saveUploadFile(ensureUploadDir, name, downloaded.bytes);
			notes.push(
				`[${prefix}Attached video saved at: ${savedPath} (${v.width}x${v.height}, ${v.duration}s, ${formatBytesShort(downloaded.bytes.byteLength)}, ${mime})]`,
			);
		}
	}

	if (msg.video_note) {
		const vn = msg.video_note;
		const downloaded = await tryDownload(vn.file_id, "Video note");
		if (downloaded) {
			const savedPath = await saveUploadFile(
				ensureUploadDir,
				`videonote-${vn.file_unique_id}.mp4`,
				downloaded.bytes,
			);
			notes.push(
				`[${prefix}Attached video note saved at: ${savedPath} (${vn.duration}s, ${formatBytesShort(downloaded.bytes.byteLength)})]`,
			);
		}
	}

	if (msg.animation) {
		const anim = msg.animation;
		const mime = anim.mime_type || "video/mp4";
		const name = anim.file_name || `animation-${anim.file_unique_id}.mp4`;
		const downloaded = await tryDownload(anim.file_id, "Animation");
		if (downloaded) {
			const savedPath = await saveUploadFile(ensureUploadDir, name, downloaded.bytes);
			notes.push(
				`[${prefix}Attached animation/GIF saved at: ${savedPath} (${anim.width}x${anim.height}, ${formatBytesShort(downloaded.bytes.byteLength)}, ${mime})]`,
			);
		}
	}

	if (msg.sticker) {
		const st = msg.sticker;
		const downloaded = await tryDownload(st.file_id, "Sticker");
		if (downloaded) {
			const ext = st.is_video ? "webm" : st.is_animated ? "tgs" : "webp";
			const savePromise = saveUploadFile(
				ensureUploadDir,
				`sticker-${st.file_unique_id}.${ext}`,
				downloaded.bytes,
			);
			if (!st.is_video && !st.is_animated && downloaded.bytes.byteLength <= MAX_INLINE_MEDIA_BYTES) {
				blocks.push({
					type: "image",
					data: toBase64ZeroCopy(downloaded.bytes),
					mimeType: "image/webp",
				});
			}
			const savedPath = await savePromise;
			const emojiTag = st.emoji ? ` emoji=${st.emoji}` : "";
			notes.push(`[${prefix}Attached sticker saved at: ${savedPath}${emojiTag}]`);
		}
	}
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (items.length <= limit) {
		return Promise.all(items.map(worker));
	}
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const run = async (): Promise<void> => {
		while (nextIndex < items.length) {
			const idx = nextIndex++;
			results[idx] = await worker(items[idx]!, idx);
		}
	};
	await Promise.all(Array.from({ length: limit }, run));
	return results;
}

/** Build ACP prompt content blocks from one message or a media-group album. */
export async function buildPromptFromMessages(params: {
	api: Api;
	config: AppConfig;
	messages: readonly Message[];
	cwd: string;
	overrideText?: string;
	selfBotId?: number;
}): Promise<AcpContentBlock[]> {
	const { api, config, messages, cwd, overrideText, selfBotId } = params;
	const primary = messages[0];
	if (!primary) return [];

	const blocks: AcpContentBlock[] = [];
	const notes: string[] = [];
	const quotePrefix = formatReplyContextPrefix(primary, { selfBotId });
	const ensureUploadDir = createUploadDirEnsurer(cwd);

	const captions = messages
		.map((m) => (m.text ?? m.caption ?? "").trim())
		.filter(Boolean);
	const baseText = (overrideText ?? captions.join("\n\n")).trim();

	const perMsgResults = await mapWithConcurrency(
		messages,
		MAX_CONCURRENT_MEDIA_ITEMS,
		async (m, i) => {
			const msgBlocks: AcpContentBlock[] = [];
			const msgNotes: string[] = [];
			if (!hasAnyMedia(m)) return { msgBlocks, msgNotes };
			const label = messages.length > 1 ? `Item ${i + 1}:` : undefined;
			await extractAttachmentsFromSingleMessage({
				api,
				config,
				msg: m,
				ensureUploadDir,
				blocks: msgBlocks,
				notes: msgNotes,
				sourceLabel: label,
			});
			return { msgBlocks, msgNotes };
		},
	);
	for (const { msgBlocks, msgNotes } of perMsgResults) {
		blocks.push(...msgBlocks);
		notes.push(...msgNotes);
	}

	// If user replied to a media message without attaching new media, include replied media too.
	const anyDirectMedia = messages.some(hasAnyMedia);
	if (!anyDirectMedia && primary.reply_to_message && hasAnyMedia(primary.reply_to_message)) {
		await extractAttachmentsFromSingleMessage({
			api,
			config,
			msg: primary.reply_to_message,
			ensureUploadDir,
			blocks,
			notes,
			sourceLabel: "Replied message:",
		});
	}

	if (primary.location) {
		notes.push(
			`[Shared location: lat=${primary.location.latitude}, lon=${primary.location.longitude}]`,
		);
	}
	if (primary.contact) {
		const name = [primary.contact.first_name, primary.contact.last_name].filter(Boolean).join(" ");
		notes.push(`[Shared contact: ${name} (${primary.contact.phone_number})]`);
	}

	const bodyParts = [baseText, notes.join("\n")].filter(Boolean);
	const combinedText = `${quotePrefix}${bodyParts.join("\n\n")}`.trim();
	if (combinedText) {
		blocks.unshift({ type: "text", text: combinedText });
	} else if (blocks.length > 0) {
		blocks.unshift({ type: "text", text: "Analyze the attached content." });
	}

	return blocks;
}

/** Build ACP prompt content blocks from a single incoming Telegram message. */
export async function buildPromptFromMessage(params: {
	api: Api;
	config: AppConfig;
	msg: Message;
	cwd: string;
	overrideText?: string;
	selfBotId?: number;
}): Promise<AcpContentBlock[]> {
	return buildPromptFromMessages({
		api: params.api,
		config: params.config,
		messages: [params.msg],
		cwd: params.cwd,
		overrideText: params.overrideText,
		selfBotId: params.selfBotId,
	});
}
