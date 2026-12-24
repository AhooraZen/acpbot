import { InputFile } from "grammy";
import { fetchPublicUrl, type LocalMediaScope, resolveLocalMediaPath } from "../../utils/media-guard";
import {
	formatSmartTelegramRichMarkdown,
	hasRichButtonsOutsideCode,
	isLikelyImageUrl,
	isValidPublicHttpHostname,
	sanitizeNativeCopyButtons,
	transformOutsideCodeBlocks,
} from "./formatter";

export interface ExtractedInlineMedia {
	id: string;
	media: {
		type: "photo" | "video" | "audio" | "document" | "animation" | "voice_note";
		media: string | InputFile | Buffer;
		caption?: string;
		title?: string;
		performer?: string;
		fileName?: string;
	};
}

export type LocalPathScope = LocalMediaScope;

/**
 * Resolves local file paths inside allowed scratch/sandbox roots.
 */
export function resolveLocalPath(rawPath: string, scope?: LocalPathScope): string | null {
	return resolveLocalMediaPath(rawPath, scope);
}

export const MAX_RICH_MESSAGE_UTF8_CHARS = 32_768;

export interface PreparedRichPayload {
	richMarkdown: string;
	richMessagePayload: Record<string, unknown>;
	finalRichMarkdown: string;
	combinedMedia: ExtractedInlineMedia[];
	richMediaOnly: ExtractedInlineMedia[];
	docMediaItems: ExtractedInlineMedia[];
	hasRichButtons: boolean;
}

const ALLOWED_RICH_MEDIA_TYPES = new Set(["photo", "video", "audio", "animation", "voice_note"]);
const DOC_URI_MD_RE = /!?\[(?:📄\s*)?([^\]]*)\]\(tg:\/\/document\?id=[^)\s]+\)/g;
const NO_COLLAPSE_TEST_RE = /\[no-collapse\]|<no-collapse\s*\/?>/i;
const NO_COLLAPSE_LEAD_RE = /^[ \t]*(?:\[no-collapse\]|<no-collapse\s*\/?>)[ \t]*\r?\n/gim;
const NO_COLLAPSE_TRAIL_RE = /\r?\n[ \t]*(?:\[no-collapse\]|<no-collapse\s*\/?>)[ \t]*$/gim;
const NO_COLLAPSE_INLINE_RE = /[ \t]*(?:\[no-collapse\]|<no-collapse\s*\/?>)[ \t]*/gi;
const FILE_URL_MD_RE = /(\]\()file:\/\/(?:localhost)?(\/[^\s)]+)(\))/gi;
const VIDEO_MEDIA_RE =
	/!?\[(?:(?:🎥|🎬|📹)\s*)?([^\]]+)\]\(((?:https?:\/\/|\/)[^\s)]+?(?:\.(?:mp4|mkv|webm|mov|avi)(?:\?[^)\s]*)?|\/[^\s)]+\.(?:mp4|mkv|webm|mov|avi)))\)|!?\[(?:🎥|🎬|📹)\s*([^\]]+)\]\(((?:https?:\/\/|\/)[^\s)]+)\)/g;
const AUDIO_MEDIA_RE =
	/!?\[(?:(?:🎵|🎙️|🔊)\s*)?([^\]]+)\]\(((?:https?:\/\/|\/)[^\s)]+?(?:\.(?:mp3|m4a|wav|ogg|flac|aac|opus)(?:\?[^)\s]*)?|\/[^\s)]+\.(?:mp3|m4a|wav|ogg|flac|aac|opus)))\)|!?\[(?:🎵|🎙️|🔊)\s*([^\]]+)\]\(((?:https?:\/\/|\/)[^\s)]+)\)/g;
const DOC_MEDIA_RE = /!?\[(?:📄|📎|📁)\s*([^\]]+)\]\(((?:https?:\/\/|\/)[^\s)]+)\)/g;
const IMAGE_MEDIA_RE =
	/!\[(?!(?:🎥|🎬|📹|🎵|🎙️|🔊|📄|📎|📁))([^\]]*)\]\(((?:https?:\/\/|\/)[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g;
const ASYNC_IMAGE_VERIFY_RE = /!\[([^\]]*)\]\(((?:https?:\/\/)[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g;
const FILE_ID_RE = /^[a-zA-Z0-9_-]{20,}$/;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const TG_ANIM_URI_RE = /tg:\/\/animation\?id=/g;
const TG_VOICE_URI_RE = /tg:\/\/voice_note\?id=/g;
const TG_MEDIA_LINK_BANG_RE = /(?<!!)\[([^\]]*)\]\((tg:\/\/(?:photo|video|audio|document)\?id=[^)\s]+)\)/g;
const TG_MEDIA_REF_RE = /!?\[([^\]]*)\]\(tg:\/\/(?:photo|video|audio)\?id=([^)\s]+)\)/g;
const MEDIA_ICON_PREFIX_RE = /^🎥\s*|^🎵\s*|^🖼️\s*/;

export function prepareRichMessageDispatchPayload(
	safeRaw: string,
	options: {
		noCollapse?: boolean;
		minCollapseLength?: number;
		isFa: boolean;
		media?: ExtractedInlineMedia[];
		isRetry?: boolean;
		senderId?: number;
		isAdmin?: boolean;
		allowedRoots?: readonly string[];
	},
): PreparedRichPayload {
	const richMarkdown = sanitizeNativeCopyButtons(
		formatSmartTelegramRichMarkdown(safeRaw, {
			noCollapse: options.noCollapse,
			minCollapseLength: options.minCollapseLength,
			isFa: options.isFa,
		}),
	);
	const pathScope: LocalPathScope | undefined =
		options.senderId !== undefined ||
		options.isAdmin !== undefined ||
		options.allowedRoots !== undefined
			? {
					senderId: options.senderId,
					isAdmin: options.isAdmin,
					allowedRoots: options.allowedRoots,
				}
			: undefined;
	const { processedMarkdown, mediaList: extractedMedia } = extractInlineMediaFromRichMarkdown(
		richMarkdown,
		{ pathScope },
	);
	const rawCombinedMedia = options.isRetry ? [] : [...(options.media || []), ...extractedMedia];
	const combinedMedia = normalizeRichMediaItems(rawCombinedMedia, pathScope);
	const richMediaOnly = combinedMedia.filter((item) => ALLOWED_RICH_MEDIA_TYPES.has(item.media?.type));
	const richMediaSpecPayload = richMediaOnly.map(({ id, media }) => {
		const { fileName: _fileName, ...specMedia } = media;
		return { id, media: specMedia };
	});
	const docMediaItems = combinedMedia.filter((item) => item.media?.type === "document");
	const appended = appendMissingRichMediaReferences(processedMarkdown, richMediaOnly);
	const finalRichMarkdown = appended.includes("tg://document?id=")
		? appended.replace(DOC_URI_MD_RE, "📄 **$1**")
		: appended;
	const mayHaveRichButtons = /<tg-button[\s>]/i.test(finalRichMarkdown);
	const hasRichButtons =
		mayHaveRichButtons &&
		(hasRichButtonsOutsideCode(finalRichMarkdown) || hasRichButtonsOutsideCode(safeRaw));
	const richMessagePayload: Record<string, unknown> = {
		markdown: finalRichMarkdown,
		...(options.isFa ? { is_rtl: true } : {}),
		...(richMediaSpecPayload.length > 0 ? { media: richMediaSpecPayload } : {}),
	};
	return {
		richMarkdown,
		richMessagePayload,
		finalRichMarkdown,
		combinedMedia,
		richMediaOnly,
		docMediaItems,
		hasRichButtons,
	};
}

/**
 * Detects and strips `[no-collapse]` / `<no-collapse/>` directives outside code blocks.
 */
export function extractNoCollapseDirective(rawText: string): { text: string; noCollapse: boolean } {
	if (!rawText) return { text: "", noCollapse: false };
	if (!NO_COLLAPSE_TEST_RE.test(rawText)) return { text: rawText, noCollapse: false };
	let noCollapse = false;
	const text = transformOutsideCodeBlocks(rawText, (m) => {
		if (!NO_COLLAPSE_TEST_RE.test(m)) return m;
		noCollapse = true;
		return m
			.replace(NO_COLLAPSE_LEAD_RE, "")
			.replace(NO_COLLAPSE_TRAIL_RE, "")
			.replace(NO_COLLAPSE_INLINE_RE, (s, o, t) =>
				o > 0 &&
				!/\s/.test(t[o - 1] ?? "") &&
				o + s.length < t.length &&
				!/\s/.test(t[o + s.length] ?? "")
					? " "
					: "",
			);
	});
	return { text, noCollapse };
}

export function extractInlineMediaFromRichMarkdown(
	markdown: string,
	options?: {
		validator?: (url: string) => boolean;
		pathScope?: LocalPathScope;
	},
): {
	processedMarkdown: string;
	mediaList: ExtractedInlineMedia[];
} {
	if (!markdown || !markdown.includes("](")) {
		return { processedMarkdown: markdown ?? "", mediaList: [] };
	}

	const pathScope = options?.pathScope;
	const mediaList: ExtractedInlineMedia[] = [];
	let index = 0;
	const processedMarkdown = transformOutsideCodeBlocks(markdown, (maskedInput) => {
		let finalMarkdown = maskedInput.includes("file://")
			? maskedInput.replace(FILE_URL_MD_RE, "$1$2$3")
			: maskedInput;

		// 1. Video: [🎥 Title](url_or_path), ![🎥 Title](url_or_path), or ![Title](path.mp4) -> tg://video?id=...
		finalMarkdown = finalMarkdown.replace(VIDEO_MEDIA_RE, (match, title1, url1, title2, url2) => {
			let target = (url1 || url2 || "").trim();
			const cleanTitle = (title1 || title2 || "").trim();
			if (target.startsWith("tg://") || mediaList.length >= 10) return match;

			if (target.startsWith("/") || target.startsWith("./")) {
				const resolved = resolveLocalPath(target, pathScope);
				if (resolved) {
					target = resolved;
				} else {
					return `[🎥 ${cleanTitle || "Video"}](${target})`;
				}
			}

			index += 1;
			const id = `v_${index}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
			mediaList.push({
				id,
				media: {
					type: "video",
					media: target,
					...(cleanTitle ? { caption: cleanTitle } : {}),
				},
			});
			return `![🎥 ${cleanTitle || "Video"}](tg://video?id=${id})`;
		});

		// 2. Audio: [🎵 Title](url_or_path), ![🎵 Title](url_or_path), or ![Title](path.mp3) -> tg://audio?id=...
		finalMarkdown = finalMarkdown.replace(AUDIO_MEDIA_RE, (match, title1, url1, title2, url2) => {
			let target = (url1 || url2 || "").trim();
			const cleanTitle = (title1 || title2 || "").trim();
			if (target.startsWith("tg://") || mediaList.length >= 10) return match;

			if (target.startsWith("/") || target.startsWith("./")) {
				const resolved = resolveLocalPath(target, pathScope);
				if (resolved) {
					target = resolved;
				} else {
					return `[🎵 ${cleanTitle || "Audio"}](${target})`;
				}
			}

			index += 1;
			const id = `a_${index}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
			mediaList.push({
				id,
				media: {
					type: "audio",
					media: target,
					...(cleanTitle ? { title: cleanTitle } : {}),
				},
			});
			return `![🎵 ${cleanTitle || "Audio"}](tg://audio?id=${id})`;
		});

		// 3. Document: [📄 Filename](url_or_path) or ![📄 Filename](url_or_path) -> tg://document?id=...
		finalMarkdown = finalMarkdown.replace(DOC_MEDIA_RE, (match, label, rawTarget) => {
			let target = (rawTarget || "").trim();
			const cleanLabel = (label || "").trim();
			if (target.startsWith("tg://") || mediaList.length >= 10) return match;

			if (target.startsWith("/") || target.startsWith("./")) {
				const resolved = resolveLocalPath(target, pathScope);
				if (resolved) {
					target = resolved;
				} else {
					return match;
				}
			}

			index += 1;
			const id = `d_${index}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
			mediaList.push({
				id,
				media: {
					type: "document",
					media: target,
					...(cleanLabel ? { fileName: cleanLabel } : {}),
				},
			});
			return `![📄 ${cleanLabel || "Document"}](tg://document?id=${id})`;
		});

		// 4. Photos: ![alt](url) -> tg://photo?id=... (remote URLs or local paths)
		// Must not match brackets with explicit video, audio, or document icons
		if (!finalMarkdown.includes("![")) return finalMarkdown;
		finalMarkdown = finalMarkdown.replace(IMAGE_MEDIA_RE, (match, alt, rawUrl) => {
			let trimmedUrl = (rawUrl || "").trim();
			const altText = (alt || "").trim();

			if (trimmedUrl.startsWith("tg://")) {
				return match;
			}

			if (trimmedUrl.startsWith("/") || trimmedUrl.startsWith("./")) {
				const resolved = resolveLocalPath(trimmedUrl, pathScope);
				if (resolved) {
					trimmedUrl = resolved;
				} else {
					const label = altText ? `🖼️ ${altText}` : "🖼️ Image";
					return `[${label}](${trimmedUrl})`;
				}
			}

			const isLikely = isLikelyImageUrl(trimmedUrl);
			const passesValidator = options?.validator ? options.validator(trimmedUrl) : true;

			if (!isLikely || !passesValidator) {
				const label = altText ? `🖼️ ${altText}` : "🖼️ Image";
				return `[${label}](${trimmedUrl})`;
			}

			if (mediaList.length >= 10) return match;
			index += 1;
			const id = `p_${index}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
			mediaList.push({
				id,
				media: {
					type: "photo",
					media: trimmedUrl,
					...(altText ? { caption: altText } : {}),
				},
			});
			return `![${altText}](tg://photo?id=${id})`;
		});

		return finalMarkdown;
	});

	return { processedMarkdown, mediaList };
}

/**
 * Fast zero-dependency image verifier (Plan 436).
 * Performs pre-flight HEAD request (with GET byte-range fallback if 405 Method Not Allowed)
 * to verify URL reachability and image Content-Type header.
 */
export async function verifyImageUrl(
	url: string,
	timeoutMs = 2500,
): Promise<{ valid: boolean; mimeType?: string; error?: string }> {
	if (!isLikelyImageUrl(url)) {
		return { valid: false, error: "URL does not appear to be an image" };
	}
	try {
		const parsed = new URL(url);
		if (!isValidPublicHttpHostname(parsed.hostname)) {
			return { valid: false, error: "Blocked non-public image host" };
		}
		const head = await fetchPublicUrl(url, {
			method: "HEAD",
			redirect: "manual",
			signal: AbortSignal.timeout(timeoutMs),
			headers: { "User-Agent": "Mozilla/5.0 (compatible; AiChatBot/1.0)" },
		});
		const ctype = head.headers.get("content-type") || "";
		if (head.ok && ctype.startsWith("image/")) {
			return { valid: true, mimeType: ctype };
		}
		if (head.status === 405) {
			const getRange = await fetchPublicUrl(url, {
				method: "GET",
				redirect: "manual",
				headers: {
					Range: "bytes=0-1024",
					"User-Agent": "Mozilla/5.0 (compatible; AiChatBot/1.0)",
				},
				signal: AbortSignal.timeout(timeoutMs),
			});
			const getCtype = getRange.headers.get("content-type") || "";
			if (getRange.ok && getCtype.startsWith("image/")) {
				return { valid: true, mimeType: getCtype };
			}
		}
	} catch (e) {
		return {
			valid: false,
			error: e instanceof Error ? e.message : "Network error",
		};
	}
	return { valid: false, error: "URL is not a reachable image" };
}

/**
 * Asynchronously verifies remote image reachability before inline extraction (Plan 436).
 */
export async function extractInlineMediaFromRichMarkdownAsync(
	markdown: string,
	options?: { timeoutMs?: number; verifyNetwork?: boolean },
): Promise<{
	processedMarkdown: string;
	mediaList: ExtractedInlineMedia[];
}> {
	if (!markdown?.includes("[")) {
		return { processedMarkdown: markdown ?? "", mediaList: [] };
	}

	if (!options?.verifyNetwork) {
		return extractInlineMediaFromRichMarkdown(markdown);
	}

	ASYNC_IMAGE_VERIFY_RE.lastIndex = 0;
	const urlsToVerify = new Set<string>();
	let m: RegExpExecArray | null;
	while ((m = ASYNC_IMAGE_VERIFY_RE.exec(markdown)) !== null) {
		const u = (m[2] || "").trim();
		if (isLikelyImageUrl(u)) {
			urlsToVerify.add(u);
		}
	}

	const verificationResults = new Map<string, boolean>();
	await Promise.all(
		[...urlsToVerify].map(async (u) => {
			const res = await verifyImageUrl(u, options?.timeoutMs ?? 2500);
			verificationResults.set(u, res.valid);
		}),
	);

	return extractInlineMediaFromRichMarkdown(markdown, {
		validator: (u) => (!HTTP_SCHEME_RE.test(u) ? true : (verificationResults.get(u) ?? false)),
	});
}

/**
 * Map InputRichMessageMedia types to valid Telegram Bot API 10.2+ markup URI schemes.
 * Telegram markup only accepts tg://photo, tg://video, and tg://audio:
 * animation travels through tg://video and voice_note travels through tg://audio.
 */
export function getRichMediaUriScheme(
	type: string | undefined,
): "photo" | "video" | "audio" | null {
	switch (type) {
		case "photo":
			return "photo";
		case "video":
		case "animation":
			return "video";
		case "audio":
		case "voice_note":
			return "audio";
		default:
			return null;
	}
}

function normalizeRichMediaItems(
	rawItems: ExtractedInlineMedia[],
	pathScope?: LocalPathScope,
): ExtractedInlineMedia[] {
	return rawItems
		.map((item) => {
			const m = item.media?.media;
			if (Buffer.isBuffer(m) || m instanceof Uint8Array) {
				return {
					...item,
					media: {
						...item.media,
						media: new InputFile(m, item.media.fileName),
					},
				};
			}
			if (typeof m === "string" && (m.startsWith("/") || m.startsWith("./"))) {
				const resolved = resolveLocalPath(m, pathScope);
				if (resolved) {
					return {
						...item,
						media: {
							...item.media,
							media: new InputFile(resolved),
						},
					};
				}
			}
			return item;
		})
		.filter((item) => {
			const m = item.media?.media;
			if (!m) return false;
			if (typeof m === "object") return true;
			if (typeof m === "string") {
				return (
					m.startsWith("http://") ||
					m.startsWith("https://") ||
					m.startsWith("attach://") ||
					FILE_ID_RE.test(m)
				);
			}
			return false;
		});
}

export function appendMissingRichMediaReferences(
	markdown: string,
	mediaItems: ExtractedInlineMedia[],
): string {
	const raw = markdown || "";
	const hasMediaItems = Boolean(mediaItems && mediaItems.length > 0);
	if (!hasMediaItems && !raw.includes("tg://")) {
		return raw;
	}
	let out = raw;
	if (out.includes("tg://")) {
		out = out
			// Normalize invalid tg://animation and tg://voice_note URI schemes to valid Telegram schemes
			.replace(TG_ANIM_URI_RE, "tg://video?id=")
			.replace(TG_VOICE_URI_RE, "tg://audio?id=")
			.replace(TG_MEDIA_LINK_BANG_RE, "![$1]($2)");

		const validIds = new Set(hasMediaItems ? mediaItems.map((item) => item.id).filter(Boolean) : []);

		// Revert orphaned tg:// media references whose ID was not provided in mediaItems,
		// preventing Telegram Bot API 400 Bad Request (RICH_MESSAGE_PHOTO_INVALID).
		out = out.replace(TG_MEDIA_REF_RE, (match, label, id) => {
			if (validIds.has(id)) {
				return match.startsWith("!") ? match : `!${match}`;
			}
			return label ? `**${label.replace(MEDIA_ICON_PREFIX_RE, "")}**` : "";
		});
	}

	if (!hasMediaItems) return out;
	const missingRefs: string[] = [];
	for (const item of mediaItems) {
		const id = item.id;
		const type = item.media?.type || "photo";
		if (!id) continue;
		const uriScheme = getRichMediaUriScheme(type);
		if (!uriScheme) continue;
		const scheme = `tg://${uriScheme}?id=${id}`;
		if (!out.includes(scheme)) {
			const defaultCaption =
				type === "audio" || type === "voice_note"
					? "❖ Audio"
					: type === "video" || type === "animation"
						? "❖ Video"
						: type === "document"
							? "❖ Document"
							: "❖ Image";
			missingRefs.push(`![${defaultCaption}](${scheme})`);
		}
	}
	if (missingRefs.length > 0) {
		out = `${out.trimEnd()}\n\n${missingRefs.join("\n")}`;
	}
	return out;
}
