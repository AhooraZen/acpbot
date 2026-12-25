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
export const MAX_RICH_MEDIA_ATTACHMENTS = 50;

export interface RichMediaBindingIssue {
	kind:
		| "missing"
		| "unused"
		| "mismatch"
		| "invalid_id"
		| "duplicate_id"
		| "too_many"
		| "missing_attachment";
	id?: string;
	scheme?: "photo" | "video" | "audio" | "animation" | "voice_note";
	boundType?: string;
	message: string;
}

export interface RichMediaPreflightResult {
	ok: boolean;
	missing: string[];
	unused: string[];
	mismatched: Array<{
		id: string;
		scheme: "photo" | "video" | "audio" | "animation" | "voice_note";
		boundType: string;
	}>;
	invalidIds: string[];
	duplicateIds: string[];
	missingAttachments: string[];
	issues: RichMediaBindingIssue[];
	error?: string;
}

export interface PreparedRichPayload {
	richMarkdown: string;
	richMessagePayload: Record<string, unknown>;
	finalRichMarkdown: string;
	combinedMedia: ExtractedInlineMedia[];
	richMediaOnly: ExtractedInlineMedia[];
	docMediaItems: ExtractedInlineMedia[];
	hasRichButtons: boolean;
	mediaPreflight: RichMediaPreflightResult;
}

const ALLOWED_RICH_MEDIA_TYPES = new Set(["photo", "video", "audio", "animation", "voice_note"]);
const MEDIA_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TG_BUTTON_OPEN_RE = /<tg-button[\s>]/i;
const TG_THINKING_TEST_RE = /<\/?tg-thinking\b/i;
const TG_THINKING_BLOCK_RE = /<tg-thinking\b[^>]*>[\s\S]*?<\/tg-thinking>/gi;
const TG_THINKING_STRAY_RE = /<\/?tg-thinking\b[^>]*>/gi;
const EXCESS_BLANKS_RE = /\n{3,}/g;
const DOC_URI_MD_RE = /!?\[(?:📄\s*)?([^\]]*)\]\(tg:\/\/document\?id=[^)\s]+\)/g;
const NO_COLLAPSE_TEST_RE = /\[no-collapse\]|<no-collapse\s*\/?>/i;
const NO_COLLAPSE_LEAD_RE = /^[ \t]*(?:\[no-collapse\]|<no-collapse\s*\/?>)[ \t]*\r?\n/gim;
const NO_COLLAPSE_TRAIL_RE = /\r?\n[ \t]*(?:\[no-collapse\]|<no-collapse\s*\/?>)[ \t]*$/gim;
const NO_COLLAPSE_INLINE_RE = /[ \t]*(?:\[no-collapse\]|<no-collapse\s*\/?>)[ \t]*/gi;
const FILE_URL_MD_RE = /(\]\()file:\/\/(?:localhost)?(\/[^\s)]+)(\))/gi;
const VIDEO_HINT_RE = /🎥|🎬|📹|\.(?:mp4|mkv|webm|mov|avi)\b/i;
const AUDIO_HINT_RE = /🎵|🎙️|🔊|\.(?:mp3|m4a|wav|ogg|flac|aac|opus)\b/i;
const DOC_HINT_RE = /📄|📎|📁/;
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
const TG_MEDIA_REF_RE = /!?\[([^\]]*)\]\(tg:\/\/(photo|video|audio)\?id=([^)\s]+)\)/g;
const TG_BINDING_REF_RE = /tg:\/\/(photo|video|audio|animation|voice_note)\?id=([^)\s"'<>]+)/g;
const MEDIA_ICON_PREFIX_RE = /^🎥\s*|^🎵\s*|^🖼️\s*/;

const SCHEME_ACCEPTED_TYPES: Readonly<Record<"photo" | "video" | "audio", ReadonlySet<string>>> = {
	photo: new Set(["photo"]),
	video: new Set(["video", "animation"]),
	audio: new Set(["audio", "voice_note"]),
};

const EMPTY_PREFLIGHT_OK: RichMediaPreflightResult = Object.freeze({
	ok: true,
	missing: [],
	unused: [],
	mismatched: [],
	invalidIds: [],
	duplicateIds: [],
	missingAttachments: [],
	issues: [],
});

/**
 * Counts Unicode scalar values (Telegram's "UTF-8 characters" metric) without allocating.
 */
export function countUnicodeCodePoints(text: string): number {
	const len = text.length;
	let count = 0;
	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				i += 1;
			}
		}
		count += 1;
	}
	return count;
}

/**
 * Fast Bot API 10.4 32,768 UTF-8 character (Unicode code point) limit check.
 */
export function exceedsRichMessageCharLimit(
	text: string,
	limit = MAX_RICH_MESSAGE_UTF8_CHARS,
): boolean {
	const len = text.length;
	if (len <= limit) return false;
	if (len > limit * 2) return true;
	let count = 0;
	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				i += 1;
			}
		}
		count += 1;
		if (count > limit) return true;
	}
	return false;
}

/**
 * Fast preflight validation of `tg://photo|video|audio?id=` markup bindings vs `media` array
 * (per Bot API 10.2–10.4 spec) to catch missing, unused, mismatched, invalid, duplicate,
 * over-limit, or unattached bindings before Telegram rejects with an opaque HTTP 400.
 */
export function validateRichMediaBindings(
	markup: string,
	media?: ReadonlyArray<ExtractedInlineMedia>,
	options?: { attachments?: ReadonlySet<string> | readonly string[] },
): RichMediaPreflightResult {
	const hasMarkupRefs = Boolean(markup && markup.includes("tg://"));
	const mediaCount = media?.length ?? 0;
	if (!hasMarkupRefs && mediaCount === 0) {
		return EMPTY_PREFLIGHT_OK;
	}

	const issues: RichMediaBindingIssue[] = [];
	const missing: string[] = [];
	const unused: string[] = [];
	const mismatched: RichMediaPreflightResult["mismatched"] = [];
	const invalidIds: string[] = [];
	const duplicateIds: string[] = [];
	const missingAttachments: string[] = [];
	const invalidIdSeen = new Set<string>();
	const duplicateIdSeen = new Set<string>();
	const missingAttachmentSeen = new Set<string>();

	const attachmentSet =
		options?.attachments instanceof Set
			? options.attachments
			: Array.isArray(options?.attachments)
				? new Set(options.attachments)
				: undefined;

	if (mediaCount > MAX_RICH_MEDIA_ATTACHMENTS) {
		issues.push({
			kind: "too_many",
			message: `too many media bindings (${mediaCount} > ${MAX_RICH_MEDIA_ATTACHMENTS})`,
		});
	}

	const bound = new Map<string, string>();
	if (media) {
		for (const item of media) {
			const id = item?.id ?? "";
			const mediaType = item?.media?.type ?? "";
			if (!MEDIA_ID_RE.test(id)) {
				if (!invalidIdSeen.has(id)) {
					invalidIdSeen.add(id);
					invalidIds.push(id);
					issues.push({
						kind: "invalid_id",
						id,
						message: `invalid media id "${id}" (must match [A-Za-z0-9_-]{1,64})`,
					});
				}
			} else if (bound.has(id)) {
				if (!duplicateIdSeen.has(id)) {
					duplicateIdSeen.add(id);
					duplicateIds.push(id);
					issues.push({
						kind: "duplicate_id",
						id,
						message: `duplicate media binding id "${id}"`,
					});
				}
			} else {
				bound.set(id, mediaType);
			}

			const rawMedia = item?.media?.media;
			if (typeof rawMedia === "string" && rawMedia.startsWith("attach://")) {
				const partName = rawMedia.slice("attach://".length);
				if (!partName || (attachmentSet !== undefined && !attachmentSet.has(partName))) {
					if (!missingAttachmentSeen.has(partName)) {
						missingAttachmentSeen.add(partName);
						missingAttachments.push(partName);
						issues.push({
							kind: "missing_attachment",
							id,
							message: partName
								? `${id || "(unknown)"}: missing multipart attachment "${partName}"`
								: `${id || "(unknown)"}: empty attach:// part name`,
						});
					}
				}
			}
		}
	}

	const refs: Array<{ scheme: "photo" | "video" | "audio" | "animation" | "voice_note"; id: string }> =
		[];
	const refKeys = new Set<string>();
	const referencedIds = new Set<string>();

	const scanSegment = (segment: string): string => {
		if (!segment.includes("tg://")) return segment;
		TG_BINDING_REF_RE.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = TG_BINDING_REF_RE.exec(segment)) !== null) {
			const scheme = match[1] as "photo" | "video" | "audio" | "animation" | "voice_note";
			const id = match[2] ?? "";
			const key = `${scheme}:${id}`;
			if (!refKeys.has(key)) {
				refKeys.add(key);
				refs.push({ scheme, id });
			}
			referencedIds.add(id);
		}
		return segment;
	};

	if (hasMarkupRefs) {
		if (markup.includes("`") || markup.includes("~~~") || markup.includes("<pre") || markup.includes("<code")) {
			transformOutsideCodeBlocks(markup, scanSegment);
		} else {
			scanSegment(markup);
		}
	}

	const missingSeen = new Set<string>();
	for (const { scheme, id } of refs) {
		if (!MEDIA_ID_RE.test(id)) {
			if (!invalidIdSeen.has(id)) {
				invalidIdSeen.add(id);
				invalidIds.push(id);
				issues.push({
					kind: "invalid_id",
					id,
					scheme,
					message: `invalid media reference id "${id}"`,
				});
			}
		}

		const boundType = bound.get(id);
		if (boundType === undefined) {
			if (!missingSeen.has(id)) {
				missingSeen.add(id);
				missing.push(id);
				issues.push({
					kind: "missing",
					id,
					scheme,
					message: `missing binding for tg://${scheme}?id=${id}`,
				});
			}
			continue;
		}

		if (scheme === "animation" || scheme === "voice_note") {
			const expected = scheme === "animation" ? "video" : "audio";
			mismatched.push({ id, scheme, boundType });
			issues.push({
				kind: "mismatch",
				id,
				scheme,
				boundType,
				message: `${id}: invalid markup scheme tg://${scheme} (use tg://${expected})`,
			});
			continue;
		}

		if (!SCHEME_ACCEPTED_TYPES[scheme].has(boundType)) {
			mismatched.push({ id, scheme, boundType });
			issues.push({
				kind: "mismatch",
				id,
				scheme,
				boundType,
				message: `${id}: tg://${scheme} cannot carry ${boundType || "unknown"}`,
			});
		}
	}

	for (const id of bound.keys()) {
		if (!referencedIds.has(id)) {
			unused.push(id);
			issues.push({
				kind: "unused",
				id,
				boundType: bound.get(id),
				message: `unused binding "${id}"`,
			});
		}
	}

	if (issues.length === 0) {
		return EMPTY_PREFLIGHT_OK;
	}

	return {
		ok: false,
		missing,
		unused,
		mismatched,
		invalidIds,
		duplicateIds,
		missingAttachments,
		issues,
		error: issues.map((i) => i.message).join("; "),
	};
}

function stripDraftOnlyThinkingTags(markdown: string): string {
	if (!markdown.includes("<") || !TG_THINKING_TEST_RE.test(markdown)) {
		return markdown;
	}
	return transformOutsideCodeBlocks(markdown, (segment) => {
		if (!segment.includes("<") || !TG_THINKING_TEST_RE.test(segment)) {
			return segment;
		}
		return segment
			.replace(TG_THINKING_BLOCK_RE, "")
			.replace(TG_THINKING_STRAY_RE, "")
			.replace(EXCESS_BLANKS_RE, "\n\n");
	}).trim();
}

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
		skipEntityDetection?: boolean;
	},
): PreparedRichPayload {
	const formattedRich = formatSmartTelegramRichMarkdown(safeRaw, {
		noCollapse: options.noCollapse,
		minCollapseLength: options.minCollapseLength,
		isFa: options.isFa,
	});
	const sanitizedButtons =
		formattedRich.includes("<") && TG_BUTTON_OPEN_RE.test(formattedRich)
			? sanitizeNativeCopyButtons(formattedRich)
			: formattedRich;
	const richMarkdown = stripDraftOnlyThinkingTags(sanitizedButtons);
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

	let combinedMedia: ExtractedInlineMedia[];
	let richMediaOnly: ExtractedInlineMedia[];
	let richMediaSpecPayload: Array<{ id: string; media: Omit<ExtractedInlineMedia["media"], "fileName"> }>;
	let docMediaItems: ExtractedInlineMedia[];

	const callerMedia = options.isRetry ? undefined : options.media;
	if (extractedMedia.length === 0 && (!callerMedia || callerMedia.length === 0)) {
		combinedMedia = [];
		richMediaOnly = [];
		richMediaSpecPayload = [];
		docMediaItems = [];
	} else {
		const rawCombinedMedia = options.isRetry
			? []
			: callerMedia && callerMedia.length > 0
				? extractedMedia.length > 0
					? [...callerMedia, ...extractedMedia]
					: callerMedia
				: extractedMedia;
		combinedMedia = normalizeRichMediaItems(rawCombinedMedia, pathScope);
		richMediaOnly = [];
		richMediaSpecPayload = [];
		docMediaItems = [];
		for (const item of combinedMedia) {
			const mediaType = item.media?.type;
			if (mediaType === "document") {
				docMediaItems.push(item);
			} else if (ALLOWED_RICH_MEDIA_TYPES.has(mediaType)) {
				richMediaOnly.push(item);
				const { fileName: _fileName, ...specMedia } = item.media;
				richMediaSpecPayload.push({ id: item.id, media: specMedia });
			}
		}
	}

	const appended = appendMissingRichMediaReferences(processedMarkdown, richMediaOnly);
	const finalRichMarkdown = appended.includes("tg://document?id=")
		? appended.replace(DOC_URI_MD_RE, "📄 **$1**")
		: appended;
	const hasRichButtons =
		finalRichMarkdown.includes("<") &&
		TG_BUTTON_OPEN_RE.test(finalRichMarkdown) &&
		hasRichButtonsOutsideCode(finalRichMarkdown);
	const mediaPreflight = validateRichMediaBindings(finalRichMarkdown, richMediaOnly);
	const richMessagePayload: Record<string, unknown> = {
		markdown: finalRichMarkdown,
		...(options.isFa ? { is_rtl: true } : {}),
		...(options.skipEntityDetection ? { skip_entity_detection: true } : {}),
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
		mediaPreflight,
	};
}

/**
 * Detects and strips `[no-collapse]` / `<no-collapse/>` directives outside code blocks.
 */
export function extractNoCollapseDirective(rawText: string): { text: string; noCollapse: boolean } {
	if (!rawText) return { text: "", noCollapse: false };
	if ((!rawText.includes("[") && !rawText.includes("<")) || !NO_COLLAPSE_TEST_RE.test(rawText)) {
		return { text: rawText, noCollapse: false };
	}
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
		if (VIDEO_HINT_RE.test(finalMarkdown)) {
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
		}

		// 2. Audio: [🎵 Title](url_or_path), ![🎵 Title](url_or_path), or ![Title](path.mp3) -> tg://audio?id=...
		if (AUDIO_HINT_RE.test(finalMarkdown)) {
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
		}

		// 3. Document: [📄 Filename](url_or_path) or ![📄 Filename](url_or_path) -> tg://document?id=...
		if (DOC_HINT_RE.test(finalMarkdown)) {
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
		}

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
	const out: ExtractedInlineMedia[] = [];
	const seenIds = new Set<string>();
	for (const rawItem of rawItems) {
		if (rawItem.id && seenIds.has(rawItem.id)) continue;
		let item = rawItem;
		const m = item.media?.media;
		if (Buffer.isBuffer(m) || m instanceof Uint8Array) {
			item = {
				...item,
				media: {
					...item.media,
					media: new InputFile(m, item.media.fileName),
				},
			};
		} else if (typeof m === "string" && (m.startsWith("/") || m.startsWith("./"))) {
			const resolved = resolveLocalPath(m, pathScope);
			if (resolved) {
				item = {
					...item,
					media: {
						...item.media,
						media: new InputFile(resolved),
					},
				};
			}
		}

		const finalMedia = item.media?.media;
		const validMedia =
			typeof finalMedia === "object"
				? finalMedia !== null
				: typeof finalMedia === "string" &&
					(finalMedia.startsWith("http://") ||
						finalMedia.startsWith("https://") ||
						(finalMedia.startsWith("attach://") && finalMedia.length > "attach://".length) ||
						FILE_ID_RE.test(finalMedia));
		if (!validMedia) continue;

		if (item.id) seenIds.add(item.id);
		out.push(item);
	}
	return out;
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

	const boundTypeById = new Map<string, string>();
	if (hasMediaItems) {
		for (const item of mediaItems) {
			if (item.id && MEDIA_ID_RE.test(item.id) && !boundTypeById.has(item.id)) {
				boundTypeById.set(item.id, item.media?.type || "photo");
			}
		}
	}

	const referencedIds = new Set<string>();
	const rewriteRefs = (segment: string): string => {
		if (!segment.includes("tg://")) return segment;
		let seg = segment
			// Normalize invalid tg://animation and tg://voice_note URI schemes to valid Telegram schemes
			.replace(TG_ANIM_URI_RE, "tg://video?id=")
			.replace(TG_VOICE_URI_RE, "tg://audio?id=")
			.replace(TG_MEDIA_LINK_BANG_RE, "![$1]($2)");

		// Reconcile tg:// media references outside code blocks against bound media items:
		// - rewrite mismatched scheme (e.g. tg://photo -> tg://video) to match the bound type
		// - revert orphaned references whose ID was not provided in mediaItems
		seg = seg.replace(TG_MEDIA_REF_RE, (match, label: string, scheme: string, id: string) => {
			const boundType = boundTypeById.get(id);
			if (boundType !== undefined) {
				referencedIds.add(id);
				const expectedScheme = getRichMediaUriScheme(boundType) ?? scheme;
				if (expectedScheme !== scheme) {
					return `![${label}](tg://${expectedScheme}?id=${id})`;
				}
				return match.startsWith("!") ? match : `!${match}`;
			}
			return label ? `**${label.replace(MEDIA_ICON_PREFIX_RE, "")}**` : "";
		});
		return seg;
	};

	let out = raw;
	if (out.includes("tg://")) {
		out =
			out.includes("`") || out.includes("~~~") || out.includes("<pre") || out.includes("<code")
				? transformOutsideCodeBlocks(out, rewriteRefs)
				: rewriteRefs(out);
	}

	if (!hasMediaItems) return out;
	const missingRefs: string[] = [];
	const appendedIds = new Set<string>();
	for (const item of mediaItems) {
		const id = item.id;
		const type = item.media?.type || "photo";
		if (!id || !MEDIA_ID_RE.test(id) || referencedIds.has(id) || appendedIds.has(id)) continue;
		const uriScheme = getRichMediaUriScheme(type);
		if (!uriScheme) continue;
		const scheme = `tg://${uriScheme}?id=${id}`;
		appendedIds.add(id);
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
	if (missingRefs.length > 0) {
		out = `${out.trimEnd()}\n\n${missingRefs.join("\n")}`;
	}
	return out;
}
