import { dlopen, FFIType, ptr, toArrayBuffer } from "bun:ffi";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

interface ClosableFfi {
	close?: () => void;
}

function openUnifiedFfi(libPath: string) {
	return dlopen(libPath, UNIFIED_CORE_FFI_DEFS);
}

type UnifiedCoreFfi = ReturnType<typeof openUnifiedFfi>;

let cachedUnifiedFfi: UnifiedCoreFfi | null | undefined;

// Retain loaded Rust cdylib handles for the lifetime of the process so Bun/JSC never
// invokes dlclose() while Rust thread_local! destructors are registered.
const retainedFfiHandles = new Set<ClosableFfi>();

function retainFfiHandle<T extends ClosableFfi>(handle: T): T {
	retainedFfiHandles.add(handle);
	return handle;
}

// Prevents JSC/Bun GC and dead-code elimination from collecting FFI argument buffers
// while Rust is reading their raw pointer across a synchronous FFI call.
let ffiGcPinSink = 0;
function keepAlive(
	a?: Uint8Array | BigUint64Array | null,
	b?: Uint8Array | BigUint64Array | null,
	c?: Uint8Array | BigUint64Array | null,
): void {
	if (a) ffiGcPinSink = (ffiGcPinSink + a.byteLength) | 0;
	if (b) ffiGcPinSink = (ffiGcPinSink + b.byteLength) | 0;
	if (c) ffiGcPinSink = (ffiGcPinSink + c.byteLength) | 0;
}
const UNCHANGED_SENTINEL = 0xffff_ffff_ffff_ffffn;
const SHARED_IN_BUF_SIZE = 64 * 1024;
const sharedInBuf = new Uint8Array(SHARED_IN_BUF_SIZE);
const sharedInPtr = ptr(sharedInBuf);
const SHARED_AUX_IN_BUF_SIZE = 4 * 1024;
const sharedAuxInBuf = new Uint8Array(SHARED_AUX_IN_BUF_SIZE);
const sharedAuxInPtr = ptr(sharedAuxInBuf);
const sharedTextEncoder = new TextEncoder();
const sharedTextDecoder = new TextDecoder();
const sharedOutLenBuf = new BigUint64Array(1);
const sharedOutLenPtr = ptr(sharedOutLenBuf);
const EMPTY_SENTINEL_BUF = new Uint8Array(1);
const EMPTY_SENTINEL_PTR = ptr(EMPTY_SENTINEL_BUF);
const DEFAULT_MODEL_NAME = "gpt-4o";
const DEFAULT_MODEL_BUF = Buffer.from(DEFAULT_MODEL_NAME, "utf-8");
const DEFAULT_MODEL_PTR = ptr(DEFAULT_MODEL_BUF);
let lastModelName = DEFAULT_MODEL_NAME;
let lastModelBuf = DEFAULT_MODEL_BUF;
let lastModelPtr = DEFAULT_MODEL_PTR;

interface EncodedFfiArg {
	readonly buf: Uint8Array;
	readonly len: number;
	readonly ptrVal: ReturnType<typeof ptr>;
}

const EMPTY_ENCODED_ARG: EncodedFfiArg = {
	buf: EMPTY_SENTINEL_BUF,
	len: 0,
	ptrVal: EMPTY_SENTINEL_PTR,
};

function encodeInput(text: string): EncodedFfiArg {
	if (!text) return EMPTY_ENCODED_ARG;
	// Worst-case UTF-8 expansion is 3 bytes per UTF-16 code unit
	if (text.length * 3 <= SHARED_IN_BUF_SIZE) {
		const { written } = sharedTextEncoder.encodeInto(text, sharedInBuf);
		return written === 0
			? EMPTY_ENCODED_ARG
			: { buf: sharedInBuf, len: written, ptrVal: sharedInPtr };
	}
	const buf = Buffer.from(text, "utf-8");
	return buf.byteLength === 0
		? EMPTY_ENCODED_ARG
		: { buf, len: buf.byteLength, ptrVal: ptr(buf) };
}

function encodeAuxInput(text: string): EncodedFfiArg {
	if (!text) return EMPTY_ENCODED_ARG;
	if (text.length * 3 <= SHARED_AUX_IN_BUF_SIZE) {
		const { written } = sharedTextEncoder.encodeInto(text, sharedAuxInBuf);
		return written === 0
			? EMPTY_ENCODED_ARG
			: { buf: sharedAuxInBuf, len: written, ptrVal: sharedAuxInPtr };
	}
	const buf = Buffer.from(text, "utf-8");
	return buf.byteLength === 0
		? EMPTY_ENCODED_ARG
		: { buf, len: buf.byteLength, ptrVal: ptr(buf) };
}

function getModelArg(model: string): { readonly buf: Buffer; readonly ptrVal: ReturnType<typeof ptr> } {
	if (model === DEFAULT_MODEL_NAME) return { buf: DEFAULT_MODEL_BUF, ptrVal: DEFAULT_MODEL_PTR };
	if (model === lastModelName) return { buf: lastModelBuf, ptrVal: lastModelPtr };
	lastModelName = model;
	lastModelBuf = Buffer.from(model, "utf-8");
	lastModelPtr = ptr(lastModelBuf);
	return { buf: lastModelBuf, ptrVal: lastModelPtr };
}

const ENV_KEY_PREFILTER_RE =
	/(?:TELEGRAM_(?:BOT_TOKEN|API_HASH|API_ID|2FA_PASSWORD|SECRET_TOKEN)|GH_TOKEN|GITHUB_(?:TOKEN|PERSONAL_ACCESS_TOKEN)|BOT_TOKEN|AI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|TAVILY_API_KEY|VIRUSTOTAL_API_KEY|SEARCH_PRIMARY_BEARER|BACKUP_ENCRYPTION_KEY|YOUTUBE_COOKIES_BASE64|DATABASE_URL|WEBUI_PASSWORD)\s*=/i;

/** Checks if text has 7+ consecutive ASCII digits immediately before ':' with >=34 trailing chars. */
export function hasBotTokenColon(text: string): boolean {
	const maxIdx = text.length - 35;
	if (maxIdx < 7) return false;
	let idx = text.indexOf(":", 7);
	while (idx !== -1 && idx <= maxIdx) {
		let digits = 0;
		for (let i = idx - 1; i >= idx - 7; i--) {
			const c = text.charCodeAt(i);
			if (c >= 48 && c <= 57) {
				digits++;
			} else {
				break;
			}
		}
		if (digits === 7) return true;
		idx = text.indexOf(":", idx + 1);
	}
	return false;
}

/** Fast zero-false-negative prefilter before running Rust FFI or JS secret regexes. */
export function mayContainSecretToken(text: string): boolean {
	if (text.length < 15) return false;
	if (text.includes("_")) {
		if (
			text.includes("ghp_") ||
			text.includes("github_pat_") ||
			text.includes("hf_") ||
			text.includes("gsk_") ||
			text.includes("gho_") ||
			text.includes("ghu_") ||
			text.includes("ghs_") ||
			text.includes("ghr_")
		) {
			return true;
		}
		if (text.includes("=") && ENV_KEY_PREFILTER_RE.test(text)) {
			return true;
		}
	}
	if (text.includes("-")) {
		if (text.includes("sk-") || text.includes("tvly-") || text.includes("PRIVATE KEY")) {
			return true;
		}
	}
	if (text.length >= 42 && text.includes(":") && hasBotTokenColon(text)) {
		return true;
	}
	if (text.length >= 34 && text.includes("AIza")) {
		return true;
	}
	return false;
}

const REPO_ROOT = resolve(import.meta.dir, "../..");

function getPlatformLibNames(): string[] {
	switch (process.platform) {
		case "win32":
			return ["bot_core.dll", "libbot_core.so", "libbot_core.dylib"];
		case "darwin":
			return ["libbot_core.dylib", "libbot_core.so", "bot_core.dll"];
		default:
			return ["libbot_core.so", "libbot_core.dylib", "bot_core.dll"];
	}
}

function resolveNativeLibPath(): string | null {
	if (process.env.BOT_CORE_LIB) {
		return existsSync(process.env.BOT_CORE_LIB) ? process.env.BOT_CORE_LIB : null;
	}

	const roots = REPO_ROOT === process.cwd() ? [REPO_ROOT] : [REPO_ROOT, process.cwd()];
	const relDirs = [
		"bin",
		"target/release",
		"crates/bot_core/target/release",
		"target/debug",
		"crates/bot_core/target/debug",
	];
	for (const libName of getPlatformLibNames()) {
		for (const root of roots) {
			for (const relDir of relDirs) {
				const candidate = join(root, relDir, libName);
				if (existsSync(candidate)) {
					return candidate;
				}
			}
		}
	}
	return null;
}

const UNIFIED_CORE_FFI_DEFS = {
	fast_clean_xml_tags: { args: [FFIType.ptr, FFIType.uint64_t, FFIType.ptr], returns: FFIType.ptr },
	fast_repair_markdown: {
		args: [FFIType.ptr, FFIType.uint64_t, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_repair_html: { args: [FFIType.ptr, FFIType.uint64_t, FFIType.ptr], returns: FFIType.ptr },
	fast_reclaim_page_cache: { args: [FFIType.ptr], returns: FFIType.ptr },
	fast_evict_path_cache: { args: [FFIType.ptr, FFIType.uint64_t], returns: FFIType.uint64_t },
	fast_count_tokens: {
		args: [FFIType.ptr, FFIType.uint64_t, FFIType.ptr, FFIType.uint64_t],
		returns: FFIType.uint64_t,
	},
	fast_resize_image: {
		args: [FFIType.ptr, FFIType.uint64_t, FFIType.u32, FFIType.u8, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_redact_secrets: { args: [FFIType.ptr, FFIType.uint64_t, FFIType.ptr], returns: FFIType.ptr },
	fast_probe_ogg_opus_duration: { args: [FFIType.ptr, FFIType.uint64_t], returns: FFIType.f64 },
	fast_decrypt_jiosaavn: {
		args: [FFIType.ptr, FFIType.uint64_t, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_image_to_sticker: {
		args: [FFIType.ptr, FFIType.uint64_t, FFIType.u8, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_edit_gif_json: { args: [FFIType.ptr, FFIType.uint64_t, FFIType.ptr], returns: FFIType.ptr },
	fast_images_to_gif_packed: {
		args: [FFIType.ptr, FFIType.uint64_t, FFIType.u32, FFIType.u32, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_collage_to_gif_packed: {
		args: [FFIType.ptr, FFIType.uint64_t, FFIType.u32, FFIType.ptr, FFIType.uint64_t, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_md_to_telegram_html: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_format_smart_telegram_rich_markdown: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_format_smart_telegram_message: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_split_telegram_html: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_split_message: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
	fast_sanitize_markdown_links: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_strip_markdown_link_urls: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_sanitize_native_copy_buttons: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_sanitize_button_url: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
	fast_detect_code_language: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_inject_rich_code_copy_buttons: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_extract_rich_buttons: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_enforce_rtl_persian_lines: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_scrub_leaked_internals: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_strip_speaker_prefixes: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_is_valid_public_http_hostname: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.u8 },
	fast_is_likely_image_url: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.u8 },
	fast_sanitize_url: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
	fast_read_tag_attr: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_strip_rich_buttons: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
	fast_format_as_expandable_quote: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_format_conditional_expandable_quote: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_preserve_rich_markdown_line_breaks: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_format_markdown_table_to_monospace_html: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_is_standalone_shell_command: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.u8 },
	fast_strip_shell_prompts: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
	fast_extract_code_and_command_copy_items: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_contains_system_prompt_leak: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.u8 },
	fast_render_modern_status_card: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_render_compact_key_value: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_render_tool_status_table: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.f64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_render_single_line_tool_markdown: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.u8, FFIType.f64, FFIType.f64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_render_mira_thinking_text: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.u8, FFIType.f64, FFIType.f64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_resolve_phase_spec: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_render_grouped_tool_status_markdown: {
		args: [FFIType.ptr, FFIType.u64, FFIType.u8, FFIType.f64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_parse_persian_number: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.f64 },
	fast_resolve_asset_item: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_try_extract_quantity_and_asset: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_match_instant_price_trigger: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_parse_duration_ms: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
	fast_next_cron_occurrence: {
		args: [FFIType.ptr, FFIType.u64, FFIType.i64, FFIType.ptr, FFIType.u64],
		returns: FFIType.i64,
	},
	fast_compute_next_run: {
		args: [
			FFIType.ptr,
			FFIType.u64,
			FFIType.ptr,
			FFIType.u64,
			FFIType.i64,
			FFIType.ptr,
			FFIType.u64,
		],
		returns: FFIType.i64,
	},
	fast_parse_schedule_descriptor: {
		args: [FFIType.ptr, FFIType.u64, FFIType.i64, FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_parse_cron_fields: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
	fast_is_pdf_buffer: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.u8 },
	fast_count_pdf_pages: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
	fast_music_normalize: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
	fast_music_match_json: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
	fast_probe_media_path: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
	fast_sanitize_unclosed_rich_tags: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_enforce_max_buttons_per_row: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_sanitize_user_envelope: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
	fast_code_graph_json: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
	fast_extract_quote_from_message: {
		args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
		returns: FFIType.ptr,
	},
} as const;

function loadUnifiedFfi(): UnifiedCoreFfi | null {
	if (cachedUnifiedFfi !== undefined) {
		return cachedUnifiedFfi;
	}
	const libPath = resolveNativeLibPath();
	if (!libPath) {
		cachedUnifiedFfi = null;
		return null;
	}
	try {
		const loaded = openUnifiedFfi(libPath);
		cachedUnifiedFfi = retainFfiHandle(loaded);
		return loaded;
	} catch (err) {
		console.warn(`[native-core] Failed to load full FFI table from ${libPath}:`, err);
		try {
			const loaded = dlopen(libPath, {
				fast_clean_xml_tags: UNIFIED_CORE_FFI_DEFS.fast_clean_xml_tags,
				fast_repair_markdown: UNIFIED_CORE_FFI_DEFS.fast_repair_markdown,
				fast_repair_html: UNIFIED_CORE_FFI_DEFS.fast_repair_html,
				fast_reclaim_page_cache: UNIFIED_CORE_FFI_DEFS.fast_reclaim_page_cache,
				fast_evict_path_cache: UNIFIED_CORE_FFI_DEFS.fast_evict_path_cache,
				fast_count_tokens: UNIFIED_CORE_FFI_DEFS.fast_count_tokens,
			}) as unknown as UnifiedCoreFfi;
			cachedUnifiedFfi = retainFfiHandle(loaded);
			return loaded;
		} catch (fallbackErr) {
			console.warn(`[native-core] Failed to load fallback FFI subset from ${libPath}:`, fallbackErr);
			cachedUnifiedFfi = null;
			return null;
		}
	}
}

export function getResolvedNativeLibPath(): string | null {
	return resolveNativeLibPath();
}

export function isNativeFfiAvailable(): boolean {
	return loadUnifiedFfi() !== null;
}
export const isNativeFormatterAvailable = isNativeFfiAvailable;
export const isNativeQuoteParserAvailable = isNativeFfiAvailable;
export const isNativeMarketNlpAvailable = isNativeFfiAvailable;
export const isNativeCronAvailable = isNativeFfiAvailable;

function readScratchBuffer(resPtr: unknown): Buffer | null {
	if (!resPtr) return null;
	const len = Number(sharedOutLenBuf[0]);
	if (len === 0) return null;
	return Buffer.from(toArrayBuffer(resPtr as number, 0, len).slice(0));
}

function decodeScratchUtf8(resPtr: unknown, len: number): string {
	return sharedTextDecoder.decode(toArrayBuffer(resPtr as number, 0, len));
}

function readScratchStringOrUnchanged(resPtr: unknown, original: string): string {
	const outLen = sharedOutLenBuf[0];
	if (outLen === UNCHANGED_SENTINEL) return original;
	if (!resPtr) return "";
	const len = Number(outLen);
	return len === 0 ? "" : decodeScratchUtf8(resPtr, len);
}

function readScratchOptionalString(resPtr: unknown): string | null {
	if (!resPtr) return null;
	const outLen = Number(sharedOutLenBuf[0]);
	return outLen === 0 ? null : decodeScratchUtf8(resPtr, outLen);
}

function readScratchJson<T>(resPtr: unknown, fallback: T): T {
	if (!resPtr) return fallback;
	const len = Number(sharedOutLenBuf[0]);
	return len === 0 ? fallback : (JSON.parse(decodeScratchUtf8(resPtr, len)) as T);
}

function encodeArgSafe(text: string): EncodedFfiArg {
	return encodeInput(text);
}

function encodeMultiArg(text: string): EncodedFfiArg {
	if (!text) return EMPTY_ENCODED_ARG;
	const buf = Buffer.from(text, "utf-8");
	return buf.byteLength > 0
		? { buf, len: buf.byteLength, ptrVal: ptr(buf) }
		: EMPTY_ENCODED_ARG;
}

type UnifiedSymbols = UnifiedCoreFfi["symbols"];

function callUnaryScratch<R>(
	symbolName: {
		[K in keyof UnifiedSymbols]: UnifiedSymbols[K] extends (
			p: ReturnType<typeof ptr>,
			l: number,
			o: ReturnType<typeof ptr>,
		) => unknown
			? K
			: never;
	}[keyof UnifiedSymbols],
	input: string,
	decode: (resPtr: unknown) => R,
	fallback: R,
): R {
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.[symbolName];
	if (typeof fn !== "function") return fallback;
	try {
		const { ptrVal, len, buf } = encodeArgSafe(input);
		sharedOutLenBuf[0] = 0n;
		const resPtr = fn(ptrVal, len, sharedOutLenPtr);
		keepAlive(buf, sharedOutLenBuf);
		return decode(resPtr);
	} catch {
		return fallback;
	}
}

function callFlaggedScratch<R>(
	symbolName: {
		[K in keyof UnifiedSymbols]: UnifiedSymbols[K] extends (
			p: ReturnType<typeof ptr>,
			l: number,
			f: number,
			o: ReturnType<typeof ptr>,
		) => unknown
			? K
			: never;
	}[keyof UnifiedSymbols],
	input: string,
	flag: number,
	decode: (resPtr: unknown) => R,
	fallback: R,
): R {
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.[symbolName];
	if (typeof fn !== "function") return fallback;
	try {
		const { ptrVal, len, buf } = encodeArgSafe(input);
		sharedOutLenBuf[0] = 0n;
		const resPtr = fn(ptrVal, len, flag, sharedOutLenPtr);
		keepAlive(buf, sharedOutLenBuf);
		return decode(resPtr);
	} catch {
		return fallback;
	}
}

function callBoolFfi(
	symbolName: {
		[K in keyof UnifiedSymbols]: UnifiedSymbols[K] extends (
			p: ReturnType<typeof ptr>,
			l: number,
		) => number
			? K
			: never;
	}[keyof UnifiedSymbols],
	input: string,
): boolean {
	if (!input) return false;
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.[symbolName];
	if (typeof fn !== "function") return false;
	try {
		const { ptrVal, len, buf } = encodeArgSafe(input);
		const res = fn(ptrVal, len) !== 0;
		keepAlive(buf);
		return res;
	} catch {
		return false;
	}
}

function invokeNative(
	fn:
		| ((
				inputPtr: ReturnType<typeof ptr>,
				inputLen: number,
				outLenPtr: ReturnType<typeof ptr>,
		  ) => unknown)
		| undefined,
	text: string,
	failClosedOnNull = false,
): string | null {
	if (!text) return "";
	if (typeof fn !== "function") return null;
	try {
		const { buf, len: inLen, ptrVal } = encodeInput(text);
		if (inLen === 0 || buf.byteLength === 0) return "";
		sharedOutLenBuf[0] = 0n;
		const resPtr = fn(ptrVal, inLen, sharedOutLenPtr);
		keepAlive(buf, sharedOutLenBuf);
		if (!resPtr) {
			if (sharedOutLenBuf[0] === UNCHANGED_SENTINEL) return text;
			return failClosedOnNull ? null : "";
		}
		const len = Number(sharedOutLenBuf[0]);
		return len === 0 ? "" : decodeScratchUtf8(resPtr, len);
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Telegram HTML tag sets & pre-sanitizers
// ---------------------------------------------------------------------------

export const ALLOWED_TELEGRAM_TAGS = new Set([
	"pre",
	"code",
	"b",
	"strong",
	"i",
	"em",
	"u",
	"ins",
	"s",
	"strike",
	"del",
	"a",
	"blockquote",
	"tg-spoiler",
	"tg-emoji",
	"tg-thinking",
]);

export const RICH_MESSAGE_ONLY_TAGS = new Set(["tg-button", "tg-button-row", "details", "summary"]);

export function fastCleanXmlTags(text: string): string {
	if (!text?.includes("<")) return text || "";
	const ffi = loadUnifiedFfi();
	return (ffi ? invokeNative(ffi.symbols.fast_clean_xml_tags, text) : null) ?? (text || "");
}

export function fastRepairMarkdown(text: string): string {
	if (!text?.includes("`")) return text || "";
	const ffi = loadUnifiedFfi();
	return (ffi ? invokeNative(ffi.symbols.fast_repair_markdown, text) : null) ?? (text || "");
}

export function fastRepairHtml(html: string): string {
	if (!html?.includes("<")) return html || "";
	const ffi = loadUnifiedFfi();
	return (ffi ? invokeNative(ffi.symbols.fast_repair_html, html) : null) ?? (html || "");
}

export function fastCountTokens(text: string, model = "gpt-4o"): number {
	if (!text) return 0;
	const ffi = loadUnifiedFfi();
	if (ffi && typeof ffi.symbols.fast_count_tokens === "function") {
		try {
			const { buf: modelBuf, ptrVal: modelPtr } = getModelArg(model || DEFAULT_MODEL_NAME);
			const { buf: textBuf, len: textLen, ptrVal: textPtr } = encodeInput(text);
			if (modelBuf.byteLength === 0 || textLen === 0) {
				return 0;
			}
			const count = ffi.symbols.fast_count_tokens(
				modelPtr,
				modelBuf.byteLength,
				textPtr,
				textLen,
			);
			keepAlive(modelBuf, textBuf);
			const numeric = Number(count);
			if (Number.isFinite(numeric) && numeric >= 0) {
				return numeric;
			}
		} catch {}
	}
	// Multilingual-aware heuristic fallback (Persian/Arabic UTF-8 bytes vs ASCII)
	const byteLen = Buffer.byteLength(text, "utf-8");
	const charLen = text.length;
	const nonAsciiBytes = Math.max(0, byteLen - charLen);
	const asciiChars = Math.max(0, charLen - nonAsciiBytes);
	return Math.ceil(asciiChars / 3.8 + nonAsciiBytes * 0.45);
}

export function reclaimPageCacheNative(): Record<string, unknown> {
	const ffi = loadUnifiedFfi();
	if (ffi && typeof ffi.symbols.fast_reclaim_page_cache === "function") {
		try {
			sharedOutLenBuf[0] = 0n;
			const resPtr = ffi.symbols.fast_reclaim_page_cache(sharedOutLenPtr);
			keepAlive(sharedOutLenBuf);
			const parsed = readScratchJson<Record<string, unknown> | null>(resPtr, null);
			if (parsed) return parsed;
		} catch {}
	}
	return {};
}

export function fastResizeImage(input: Buffer, maxDim = 1024, quality = 80): Buffer | null {
	if (!input || input.length === 0) return null;
	const ffi = loadUnifiedFfi();
	if (!ffi || typeof ffi.symbols.fast_resize_image !== "function") return null;
	try {
		sharedOutLenBuf[0] = 0n;
		const resPtr = ffi.symbols.fast_resize_image(
			ptr(input),
			input.byteLength,
			maxDim,
			quality,
			sharedOutLenPtr,
		);
		keepAlive(input, sharedOutLenBuf);
		return readScratchBuffer(resPtr);
	} catch {
		return null;
	}
}

export function fastRedactSecrets(text: string): string | null {
	if (!text) return "";
	if (!mayContainSecretToken(text)) return text;
	const ffi = loadUnifiedFfi();
	if (!ffi || typeof ffi.symbols.fast_redact_secrets !== "function") return null;
	return invokeNative(ffi.symbols.fast_redact_secrets, text, true);
}

export function fastProbeOggOpusDuration(buf: Buffer): number | null {
	if (!buf || buf.length < 28) return null;
	const ffi = loadUnifiedFfi();
	if (!ffi || typeof ffi.symbols.fast_probe_ogg_opus_duration !== "function") return null;
	try {
		const dur = ffi.symbols.fast_probe_ogg_opus_duration(ptr(buf), buf.byteLength);
		keepAlive(buf);
		return typeof dur === "number" && Number.isFinite(dur) && dur > 0 ? dur : null;
	} catch {
		return null;
	}
}

export function fastDecryptJioSaavn(encryptedUrl: string): string | null {
	if (!encryptedUrl) return null;
	const ffi = loadUnifiedFfi();
	if (!ffi || typeof ffi.symbols.fast_decrypt_jiosaavn !== "function") return null;
	const res = invokeNative(ffi.symbols.fast_decrypt_jiosaavn, encryptedUrl);
	return res && res.length > 0 ? res : null;
}

export function fastImageToSticker(input: Buffer, padToSquare = false): Buffer | null {
	if (!input || input.length === 0) return null;
	const ffi = loadUnifiedFfi();
	if (!ffi || typeof ffi.symbols.fast_image_to_sticker !== "function") return null;
	try {
		sharedOutLenBuf[0] = 0n;
		const resPtr = ffi.symbols.fast_image_to_sticker(
			ptr(input),
			input.byteLength,
			padToSquare ? 1 : 0,
			sharedOutLenPtr,
		);
		keepAlive(input, sharedOutLenBuf);
		return readScratchBuffer(resPtr);
	} catch {
		return null;
	}
}

/**
 * Packs multiple byte buffers into a single contiguous little-endian length-prefixed
 * Uint8Array (`[u32 count, (u32 len, bytes)...]`) so no movable JS Buffer pointers are
 * ever stored in a pointer-of-pointers array across FFI.
 */
function packBuffersForFfi(
	images: readonly Buffer[],
): { packed: Uint8Array; count: number } | null {
	let count = 0;
	let totalBytes = 4;
	for (const img of images) {
		if (!img || img.byteLength === 0) continue;
		if (img.byteLength > 0xffff_ffff) return null;
		count += 1;
		totalBytes += 4 + img.byteLength;
	}
	if (count === 0) return null;

	const packed = new Uint8Array(totalBytes);
	const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
	view.setUint32(0, count, true);
	let offset = 4;
	for (const img of images) {
		if (!img || img.byteLength === 0) continue;
		view.setUint32(offset, img.byteLength, true);
		offset += 4;
		packed.set(img, offset);
		offset += img.byteLength;
	}
	return { packed, count };
}

/**
 * Creates an animated GIF slideshow from multiple in-memory image buffers.
 */
export function fastImagesToGif(images: Buffer[], frameDelayMs = 800, maxDim = 512): Buffer | null {
	if (!images || images.length < 2) return null;
	const ffi = loadUnifiedFfi();
	if (!ffi || typeof ffi.symbols.fast_images_to_gif_packed !== "function") return null;
	try {
		const encoded = packBuffersForFfi(images);
		if (!encoded || encoded.count < 2) return null;
		sharedOutLenBuf[0] = 0n;
		const resPtr = ffi.symbols.fast_images_to_gif_packed(
			ptr(encoded.packed),
			encoded.packed.byteLength,
			frameDelayMs,
			maxDim,
			sharedOutLenPtr,
		);
		keepAlive(encoded.packed, sharedOutLenBuf);
		return readScratchBuffer(resPtr);
	} catch {
		return null;
	}
}

export function fastCollageToGif(
	images: Buffer[],
	frameDelayMs = 600,
	layout = "spotlight",
): Buffer | null {
	if (!images || images.length < 2 || images.length > 9) return null;
	const ffi = loadUnifiedFfi();
	if (!ffi || typeof ffi.symbols.fast_collage_to_gif_packed !== "function") return null;
	try {
		const encoded = packBuffersForFfi(images);
		if (!encoded || encoded.count < 2 || encoded.count > 9) return null;
		const layoutBuf = Buffer.from(layout || "spotlight", "utf-8");
		sharedOutLenBuf[0] = 0n;
		const resPtr = ffi.symbols.fast_collage_to_gif_packed(
			ptr(encoded.packed),
			encoded.packed.byteLength,
			frameDelayMs,
			ptr(layoutBuf),
			layoutBuf.byteLength,
			sharedOutLenPtr,
		);
		keepAlive(encoded.packed, layoutBuf, sharedOutLenBuf);
		return readScratchBuffer(resPtr);
	} catch {
		return null;
	}
}

export function fastEditGifJson(specJson: string): string | null {
	if (!specJson) return null;
	return callUnaryScratch("fast_edit_gif_json", specJson, readScratchOptionalString, null);
}

// ============================================================================
// Telegram Formatter Pipeline FFI (Rust-Only Native Engine)
// ============================================================================

type UnaryStringSymbol = {
	[K in keyof UnifiedSymbols]: UnifiedSymbols[K] extends (
		p: ReturnType<typeof ptr>,
		l: number,
		o: ReturnType<typeof ptr>,
	) => unknown
		? K
		: never;
}[keyof UnifiedSymbols];

function callFormatterUnaryString(
	symbolName: UnaryStringSymbol,
	input: string,
	fallback = input || "",
): string {
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.[symbolName];
	if (typeof fn !== "function") return fallback;
	try {
		const { ptrVal, len, buf } = encodeArgSafe(input);
		sharedOutLenBuf[0] = 0n;
		const resPtr = fn(ptrVal, len, sharedOutLenPtr);
		keepAlive(buf, sharedOutLenBuf);
		return readScratchStringOrUnchanged(resPtr, input);
	} catch {
		return fallback;
	}
}

function callSmartMarkdownNative(
	symbolName: "fast_format_smart_telegram_rich_markdown" | "fast_format_smart_telegram_message",
	md: string,
	isFa: boolean,
	optionsJson: string | undefined,
	fallback: string,
): string {
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.[symbolName];
	if (typeof fn !== "function") return fallback;
	try {
		const inArg = encodeInput(md);
		const optsArg = encodeAuxInput(optionsJson ?? "");
		sharedOutLenBuf[0] = 0n;
		const resPtr = fn(
			inArg.ptrVal,
			inArg.len,
			isFa ? 1 : 0,
			optsArg.ptrVal,
			optsArg.len,
			sharedOutLenPtr,
		);
		keepAlive(inArg.buf, optsArg.buf, sharedOutLenBuf);
		return readScratchStringOrUnchanged(resPtr, md);
	} catch {
		return fallback;
	}
}

export function mdToTelegramHtmlNative(md: string, isFa: boolean): string {
	return callFlaggedScratch(
		"fast_md_to_telegram_html",
		md,
		isFa ? 1 : 0,
		(r) => readScratchStringOrUnchanged(r, md),
		md || "",
	);
}

export function formatSmartTelegramRichMarkdownNative(
	md: string,
	isFa: boolean,
	optionsJson?: string,
): string {
	return callSmartMarkdownNative(
		"fast_format_smart_telegram_rich_markdown",
		md,
		isFa,
		optionsJson,
		fastRepairMarkdown(md || ""),
	);
}

export function formatSmartTelegramMessageNative(
	md: string,
	isFa: boolean,
	optionsJson?: string,
): string {
	return callSmartMarkdownNative(
		"fast_format_smart_telegram_message",
		md,
		isFa,
		optionsJson,
		md || "",
	);
}

export function splitTelegramHtmlNative(html: string, maxLen: number): string[] {
	return callFlaggedScratch(
		"fast_split_telegram_html",
		html,
		Math.max(1, Math.floor(maxLen)),
		(r) => readScratchJson<string[]>(r, []),
		html ? [html] : [],
	);
}

export function splitMessageNative(text: string): string[] {
	return callUnaryScratch(
		"fast_split_message",
		text,
		(r) => readScratchJson<string[]>(r, []),
		text ? [text] : [],
	);
}

export function sanitizeMarkdownLinksNative(markdown: string): string {
	if (!markdown) return "";
	return callFormatterUnaryString("fast_sanitize_markdown_links", markdown);
}

const MD_LINK_URL_STRIP_RE = /(!?\[([^\]]+)\]\(([^)]+)\))/g;
const TG_TIME_MD_RE = /!\[[^\]]*\]\(tg:\/\/time\?[^)\s]+\)/g;
const STRIP_TG_BTN_ROW_RE = /<tg-button-row\b[^>]*>[\s\S]*?<\/tg-button-row>/gi;
const STRIP_TG_BTN_RE = /<tg-button(?:\s[^>]*)?>[\s\S]*?<\/tg-button>/gi;
const HAS_TG_BTN_CI_RE = /<tg-button/i;
const HAS_TG_BTN_ROW_CI_RE = /<tg-button-row/i;

export function stripMarkdownLinkUrlsNative(markdown: string): string {
	if (!markdown || !markdown.includes("](")) return markdown || "";
	const stashedTimeTags: string[] = [];
	const input = markdown.includes("tg://time?")
		? markdown.replace(TG_TIME_MD_RE, (m) => {
				const idx = stashedTimeTags.push(m) - 1;
				return `\u0000TG_TIME_${idx}\u0000`;
			})
		: markdown;
	let out: string | undefined;
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.fast_strip_markdown_link_urls;
	if (typeof fn === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(input);
			sharedOutLenBuf[0] = 0n;
			const resPtr = fn(ptrVal, len, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			out = readScratchStringOrUnchanged(resPtr, input);
		} catch {}
	}
	if (out === undefined) {
		out = input.replace(MD_LINK_URL_STRIP_RE, (match, _full, label, url) =>
			String(url).startsWith("tg://time?") ? match : String(label),
		);
	}
	if (stashedTimeTags.length > 0) {
		out = out.replace(/\u0000TG_TIME_(\d+)\u0000/g, (_m, i) => stashedTimeTags[Number(i)] ?? "");
	}
	return out;
}

export function sanitizeNativeCopyButtonsNative(text: string): string {
	if (!text || !text.includes("<") || (!text.includes("<tg-button") && !HAS_TG_BTN_CI_RE.test(text))) {
		return text || "";
	}
	return callFormatterUnaryString("fast_sanitize_native_copy_buttons", text);
}

export function sanitizeButtonUrlNative(rawUrl: string): string | null {
	return callUnaryScratch("fast_sanitize_button_url", rawUrl, readScratchOptionalString, null);
}

export function detectCodeLanguageNative(
	code: string,
	declaredLang?: string,
	isFa = true,
): Record<string, unknown> {
	const ffi = loadUnifiedFfi();
	if (ffi && typeof ffi.symbols.fast_detect_code_language === "function") {
		try {
			const c = encodeInput(code);
			const l = encodeAuxInput(declaredLang ?? "");
			sharedOutLenBuf[0] = 0n;
			const resPtr = ffi.symbols.fast_detect_code_language(
				c.ptrVal,
				c.len,
				l.ptrVal,
				l.len,
				isFa ? 1 : 0,
				sharedOutLenPtr,
			);
			keepAlive(c.buf, l.buf, sharedOutLenBuf);
			return readScratchJson<Record<string, unknown>>(resPtr, {});
		} catch {}
	}
	const lang = (declaredLang || "code").trim().toLowerCase() || "code";
	const upper = lang === "code" ? "" : lang.toUpperCase();
	const copyLabelFa = upper ? `◈ کپی کد ${upper}` : "◈ کپی کد";
	const copyLabelEn = upper ? `◈ Copy ${upper}` : "◈ Copy Code";
	return {
		canonicalLang: lang,
		label: isFa ? copyLabelFa : copyLabelEn,
		displayFa: upper || "کد",
		displayEn: upper || "Code",
		copyLabelFa,
		copyLabelEn,
		isShell: false,
		copyText: (code || "").trim(),
	};
}

export function injectRichCodeCopyButtonsNative(markdown: string, isFa: boolean): string {
	if (!markdown || (!markdown.includes("```") && !markdown.includes("~~~"))) {
		return markdown || "";
	}
	return callFlaggedScratch(
		"fast_inject_rich_code_copy_buttons",
		markdown,
		isFa ? 1 : 0,
		(r) => readScratchStringOrUnchanged(r, markdown),
		markdown || "",
	);
}

export function extractRichButtonsNative(
	text: string,
	isFa: boolean,
): { cleanedText: string; inlineKeyboard: Array<Array<Record<string, unknown>>> } {
	return callFlaggedScratch(
		"fast_extract_rich_buttons",
		text,
		isFa ? 1 : 0,
		(r) => readScratchJson(r, { cleanedText: text, inlineKeyboard: [] }),
		{ cleanedText: text || "", inlineKeyboard: [] },
	);
}

export function enforceRtlPersianLinesNative(text: string, isFa: boolean): string {
	return callFlaggedScratch(
		"fast_enforce_rtl_persian_lines",
		text,
		isFa ? 1 : 0,
		(r) => readScratchStringOrUnchanged(r, text),
		text || "",
	);
}

export function scrubLeakedInternalsNative(text: string): string {
	return callFormatterUnaryString("fast_scrub_leaked_internals", text);
}

export function stripSpeakerPrefixesNative(text: string): string {
	return callFormatterUnaryString("fast_strip_speaker_prefixes", text);
}

export function isValidPublicHttpHostnameNative(hostname: string): boolean {
	return callBoolFfi("fast_is_valid_public_http_hostname", hostname);
}

export function isLikelyImageUrlNative(url: string): boolean {
	if (callBoolFfi("fast_is_likely_image_url", url)) return true;
	return (
		!isNativeFfiAvailable() &&
		/\.(?:jpe?g|png|webp|gif|bmp|svg|ico)(?:[?#].*)?$/i.test((url || "").trim())
	);
}

export function sanitizeUrlNative(rawUrl: string): string | null {
	return callUnaryScratch("fast_sanitize_url", rawUrl, readScratchOptionalString, null);
}

export function stripRichButtonsNative(markdown: string): string {
	if (
		!markdown ||
		!markdown.includes("<") ||
		(!markdown.includes("<tg-button") && !HAS_TG_BTN_CI_RE.test(markdown))
	) {
		return markdown || "";
	}
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.fast_strip_rich_buttons;
	if (typeof fn === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(markdown);
			sharedOutLenBuf[0] = 0n;
			const resPtr = fn(ptrVal, len, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			return readScratchStringOrUnchanged(resPtr, markdown);
		} catch {}
	}
	return markdown.replace(STRIP_TG_BTN_ROW_RE, "").replace(STRIP_TG_BTN_RE, "");
}

export function formatAsExpandableQuoteNative(html: string): string {
	if (!html) return "";
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.fast_format_as_expandable_quote;
	if (typeof fn === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(html);
			sharedOutLenBuf[0] = 0n;
			const resPtr = fn(ptrVal, len, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			return readScratchStringOrUnchanged(resPtr, html);
		} catch {}
	}
	return `<blockquote expandable>${html}</blockquote>`;
}

export function formatConditionalExpandableQuoteNative(html: string, minLength: number): string {
	if (!html) return "";
	const min = Math.max(0, Math.floor(minLength));
	if (html.length < min) return html;
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.fast_format_conditional_expandable_quote;
	if (typeof fn === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(html);
			sharedOutLenBuf[0] = 0n;
			const resPtr = fn(ptrVal, len, min, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			return readScratchStringOrUnchanged(resPtr, html);
		} catch {}
	}
	return `<blockquote expandable>${html}</blockquote>`;
}

export function preserveRichMarkdownLineBreaksNative(markdown: string): string {
	return callFormatterUnaryString("fast_preserve_rich_markdown_line_breaks", markdown);
}

export function isStandaloneShellCommandNative(text: string): boolean {
	return callBoolFfi("fast_is_standalone_shell_command", text);
}

export function stripShellPromptsNative(code: string): string {
	return callFormatterUnaryString("fast_strip_shell_prompts", code);
}

export function extractCodeAndCommandCopyItemsNative(
	markdown: string,
	isFa: boolean,
): Array<Record<string, unknown>> {
	return callFlaggedScratch(
		"fast_extract_code_and_command_copy_items",
		markdown,
		isFa ? 1 : 0,
		(r) => readScratchJson<Array<Record<string, unknown>>>(r, []),
		[],
	);
}

// ============================================================================
// Market Persian NLP Native FFI
// ============================================================================

export interface NativeResolvedAssetItem {
	item: string;
	category: string;
	defaultUnit?: string;
	isCrypto?: boolean;
	cryptoSymbols?: string[];
}

export interface NativeInstantTriggerMatch {
	matched: boolean;
	category?: string;
	item?: string;
	isCrypto?: boolean;
	cryptoSymbols?: string[];
	amount?: number;
	unitLabel?: string;
	rawQuery?: string;
}

export function parsePersianNumberNative(str: string): number | null {
	if (!str) return null;
	const ffi = loadUnifiedFfi();
	if (!ffi || typeof ffi.symbols.fast_parse_persian_number !== "function") return null;
	try {
		const { ptrVal, len, buf } = encodeArgSafe(str);
		const val = ffi.symbols.fast_parse_persian_number(ptrVal, len);
		keepAlive(buf);
		return Number.isFinite(val) ? val : null;
	} catch {
		return null;
	}
}

export function resolveAssetItemNative(
	assetPart: string,
	unit?: string,
): NativeResolvedAssetItem | null {
	const ffi = loadUnifiedFfi();
	if (!ffi || typeof ffi.symbols.fast_resolve_asset_item !== "function") return null;
	try {
		const a = encodeInput(assetPart);
		const u = encodeAuxInput(unit ?? "");
		sharedOutLenBuf[0] = 0n;
		const resPtr = ffi.symbols.fast_resolve_asset_item(
			a.ptrVal,
			a.len,
			u.ptrVal,
			u.len,
			sharedOutLenPtr,
		);
		keepAlive(a.buf, u.buf, sharedOutLenBuf);
		return !resPtr || sharedOutLenBuf[0] === 0n
			? null
			: readScratchJson<NativeResolvedAssetItem | null>(resPtr, null);
	} catch {
		return null;
	}
}

export function tryExtractQuantityAndAssetNative(
	cleanText: string,
): NativeInstantTriggerMatch | null {
	if (!cleanText) return null;
	return callUnaryScratch(
		"fast_try_extract_quantity_and_asset",
		cleanText,
		(r) =>
			!r || sharedOutLenBuf[0] === 0n
				? null
				: readScratchJson<NativeInstantTriggerMatch | null>(r, null),
		null,
	);
}

export function matchInstantPriceTriggerNative(rawText: string): NativeInstantTriggerMatch {
	if (!rawText) return { matched: false };
	return callUnaryScratch(
		"fast_match_instant_price_trigger",
		rawText,
		(r) =>
			!r || sharedOutLenBuf[0] === 0n
				? { matched: false }
				: readScratchJson<NativeInstantTriggerMatch>(r, { matched: false }),
		{ matched: false },
	);
}

const CRON_FFI_NONE = -9_000_000_000_000_001;
const CRON_FFI_NEEDS_DST = -9_000_000_000_000_002;

function toCronI64Result(raw: bigint | number): CronI64NativeResult {
	const num = Number(raw);
	if (num === CRON_FFI_NONE) return { status: "none" };
	if (num === CRON_FFI_NEEDS_DST) return { status: "needs_dst" };
	return { status: "ok", value: num };
}

export type CronI64NativeResult =
	| { status: "ok"; value: number }
	| { status: "none" }
	| { status: "needs_dst" }
	| { status: "unavailable" };

export type CronScheduleOutcomeNative =
	| {
			status: "ok";
			kind: "cron" | "interval" | "once";
			normalizedExpr: string;
			initialNextRun: number;
	  }
	| {
			status: "needs_dst_iso";
			year: number;
			month: number;
			day: number;
			hour: number;
			minute: number;
			second: number;
			normalizedExpr: string;
	  }
	| {
			status: "needs_dst_cron";
			normalizedExpr: string;
			rawExpr: string;
	  }
	| {
			status: "error";
			error: string;
	  };

export interface CronFieldsNative {
	minutesLow: number;
	minutesHigh: number;
	hours: number;
	daysOfMonth: number;
	months: number;
	daysOfWeek: number;
	isDomRestricted: boolean;
	isDowRestricted: boolean;
	normalizedExpr: string;
}

export interface WallClockComponentsNative {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	weekday: number;
}

export function fastParseDurationMsNative(input: string): number | null | undefined {
	const ffi = loadUnifiedFfi();
	if (!ffi) return undefined;
	try {
		const { ptrVal, len, buf } = encodeArgSafe(input);
		const raw = ffi.symbols.fast_parse_duration_ms(ptrVal, len);
		keepAlive(buf);
		const num = Number(raw);
		return num > 0 ? num : null;
	} catch {
		return undefined;
	}
}

export function fastNextCronOccurrenceNative(
	expr: string,
	fromTimeMs: number,
	tz: string,
): CronI64NativeResult {
	const ffi = loadUnifiedFfi();
	if (!ffi || !Number.isFinite(fromTimeMs)) {
		return ffi ? { status: "none" } : { status: "unavailable" };
	}
	try {
		const exprArg = encodeInput(expr);
		const tzArg = encodeAuxInput(tz);
		const raw = ffi.symbols.fast_next_cron_occurrence(
			exprArg.ptrVal,
			exprArg.len,
			Math.trunc(fromTimeMs),
			tzArg.ptrVal,
			tzArg.len,
		);
		keepAlive(exprArg.buf, tzArg.buf);
		return toCronI64Result(raw);
	} catch {
		return { status: "unavailable" };
	}
}

export function fastComputeNextRunNative(
	kind: "cron" | "interval" | "once",
	expr: string,
	fromTimeMs: number,
	tz: string,
): CronI64NativeResult {
	const ffi = loadUnifiedFfi();
	if (!ffi || !Number.isFinite(fromTimeMs)) {
		return ffi ? { status: "none" } : { status: "unavailable" };
	}
	try {
		const kindArg = encodeMultiArg(kind);
		const exprArg = encodeInput(expr);
		const tzArg = encodeAuxInput(tz);
		const raw = ffi.symbols.fast_compute_next_run(
			kindArg.ptrVal,
			kindArg.len,
			exprArg.ptrVal,
			exprArg.len,
			Math.trunc(fromTimeMs),
			tzArg.ptrVal,
			tzArg.len,
		);
		keepAlive(kindArg.buf, exprArg.buf, tzArg.buf);
		return toCronI64Result(raw);
	} catch {
		return { status: "unavailable" };
	}
}

export function fastParseScheduleDescriptorNative(
	schedule: string,
	nowMs: number,
	tz: string,
): CronScheduleOutcomeNative | null {
	const ffi = loadUnifiedFfi();
	if (!ffi || !Number.isFinite(nowMs)) return null;
	try {
		const schedArg = encodeInput(schedule);
		const tzArg = encodeAuxInput(tz);
		sharedOutLenBuf[0] = 0n;
		const resPtr = ffi.symbols.fast_parse_schedule_descriptor(
			schedArg.ptrVal,
			schedArg.len,
			Math.trunc(nowMs),
			tzArg.ptrVal,
			tzArg.len,
			sharedOutLenPtr,
		);
		keepAlive(schedArg.buf, tzArg.buf, sharedOutLenBuf);
		return readScratchJson<CronScheduleOutcomeNative | null>(resPtr, null);
	} catch {
		return null;
	}
}

export function fastParseCronFieldsNative(expr: string): CronFieldsNative | null | undefined {
	const ffi = loadUnifiedFfi();
	if (!ffi) return undefined;
	try {
		const { ptrVal, len, buf } = encodeArgSafe(expr);
		sharedOutLenBuf[0] = 0n;
		const resPtr = ffi.symbols.fast_parse_cron_fields(ptrVal, len, sharedOutLenPtr);
		keepAlive(buf, sharedOutLenBuf);
		return readScratchJson<CronFieldsNative | null>(resPtr, null);
	} catch {
		return undefined;
	}
}

export function containsSystemPromptLeakNative(text: string): boolean {
	return callBoolFfi("fast_contains_system_prompt_leak", text);
}

export function renderModernStatusCardNative(itemsJson: string, isFa: boolean): string {
	return callFlaggedScratch(
		"fast_render_modern_status_card",
		itemsJson,
		isFa ? 1 : 0,
		(r) => readScratchStringOrUnchanged(r, ""),
		"",
	);
}

export function renderCompactKeyValueNative(pairsJson: string): string {
	return callUnaryScratch(
		"fast_render_compact_key_value",
		pairsJson,
		(r) => readScratchStringOrUnchanged(r, ""),
		"",
	);
}

function callTimedItemsNative(
	symbolName: "fast_render_tool_status_table" | "fast_render_grouped_tool_status_markdown",
	itemsJson: string,
	isFa: boolean,
	nowMs: number,
): string {
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.[symbolName];
	if (typeof fn !== "function") return "";
	try {
		const { ptrVal, len, buf } = encodeArgSafe(itemsJson);
		sharedOutLenBuf[0] = 0n;
		const resPtr = fn(ptrVal, len, isFa ? 1 : 0, nowMs, sharedOutLenPtr);
		keepAlive(buf, sharedOutLenBuf);
		return readScratchStringOrUnchanged(resPtr, "");
	} catch {
		return "";
	}
}

function callElapsedItemsNative(
	symbolName: "fast_render_single_line_tool_markdown" | "fast_render_mira_thinking_text",
	itemsJson: string,
	isFa: boolean,
	elapsedSec: number | undefined,
	nowMs: number,
): string {
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.[symbolName];
	if (typeof fn !== "function") return "";
	try {
		const { ptrVal, len, buf } = encodeArgSafe(itemsJson);
		sharedOutLenBuf[0] = 0n;
		const resPtr = fn(
			ptrVal,
			len,
			isFa ? 1 : 0,
			elapsedSec !== undefined ? 1 : 0,
			elapsedSec ?? 0,
			nowMs,
			sharedOutLenPtr,
		);
		keepAlive(buf, sharedOutLenBuf);
		return readScratchStringOrUnchanged(resPtr, "");
	} catch {
		return "";
	}
}

export function renderToolStatusTableNative(
	itemsJson: string,
	isFa: boolean,
	nowMs = Date.now(),
): string {
	return callTimedItemsNative("fast_render_tool_status_table", itemsJson, isFa, nowMs);
}

export function renderSingleLineToolMarkdownNative(
	itemsJson: string,
	isFa: boolean,
	elapsedSec?: number,
	nowMs = Date.now(),
): string {
	return callElapsedItemsNative(
		"fast_render_single_line_tool_markdown",
		itemsJson,
		isFa,
		elapsedSec,
		nowMs,
	);
}

export function renderMiraThinkingTextNative(
	itemsJson: string,
	isFa: boolean,
	elapsedSec?: number,
	nowMs = Date.now(),
): string {
	return callElapsedItemsNative(
		"fast_render_mira_thinking_text",
		itemsJson,
		isFa,
		elapsedSec,
		nowMs,
	);
}

export interface NativePhaseSpec {
	readonly key: string;
	readonly icon: string;
	readonly activeEn: string;
	readonly doneEn: string;
	readonly activeFa: string;
	readonly doneFa: string;
	readonly unitEn: string;
	readonly unitFa: string;
}

const DEFAULT_NATIVE_PHASE_SPEC: NativePhaseSpec = {
	key: "tool:unknown",
	icon: "⌘",
	activeEn: "Running tool",
	doneEn: "Running tool",
	activeFa: "اجرای ابزار",
	doneFa: "اجرای ابزار",
	unitEn: "runs",
	unitFa: "مورد",
};

export function resolvePhaseSpecNative(itemJson: string, isFa: boolean): NativePhaseSpec {
	return callFlaggedScratch(
		"fast_resolve_phase_spec",
		itemJson,
		isFa ? 1 : 0,
		(r) => readScratchJson<NativePhaseSpec>(r, DEFAULT_NATIVE_PHASE_SPEC),
		DEFAULT_NATIVE_PHASE_SPEC,
	);
}

export function renderGroupedToolStatusMarkdownNative(
	itemsJson: string,
	isFa: boolean,
	nowMs = Date.now(),
): string {
	return callTimedItemsNative("fast_render_grouped_tool_status_markdown", itemsJson, isFa, nowMs);
}

// ============================================================================
// Step 4 Native Acceleration Wrappers (PDF, Music Matcher, Media Probe, Rich)
// ============================================================================

export function isPdfBufferNative(buf: Uint8Array): boolean {
	if (buf.byteLength < 5) return false;
	const ffi = loadUnifiedFfi();
	if (!ffi) return false;
	try {
		const res = ffi.symbols.fast_is_pdf_buffer(ptr(buf), buf.byteLength);
		keepAlive(buf);
		return res === 1;
	} catch {
		return false;
	}
}

export function countPdfPagesNative(buf: Uint8Array): number | null {
	if (buf.byteLength < 5) return 0;
	const ffi = loadUnifiedFfi();
	if (!ffi) return null;
	try {
		const res = ffi.symbols.fast_count_pdf_pages(ptr(buf), buf.byteLength);
		keepAlive(buf);
		return typeof res === "number" && res >= 0 ? res : null;
	} catch {
		return null;
	}
}

export function musicNormalizeNative(text: string): string {
	return callFormatterUnaryString("fast_music_normalize", text);
}

export function musicMatchJsonNative<T>(req: Record<string, unknown>): T | null {
	return callUnaryScratch(
		"fast_music_match_json",
		JSON.stringify(req),
		(r) => readScratchJson<T | null>(r, null),
		null,
	);
}

export interface NativeMediaProbeInfo {
	duration?: number;
	width?: number;
	height?: number;
	codec_name?: string;
	bit_rate?: number;
	size?: number;
	format_name?: string;
}

export function probeMediaPathNative(filePath: string): NativeMediaProbeInfo | null {
	if (!filePath) return null;
	return callUnaryScratch(
		"fast_probe_media_path",
		filePath,
		(r) => readScratchJson<NativeMediaProbeInfo | null>(r, null),
		null,
	);
}

export function sanitizeUnclosedRichTagsNative(markdown: string): string {
	if (!markdown || !markdown.includes("<")) return markdown || "";
	return callFormatterUnaryString("fast_sanitize_unclosed_rich_tags", markdown);
}

export function enforceMaxButtonsPerRowNative(markdown: string): string {
	if (
		!markdown ||
		!markdown.includes("<") ||
		(!markdown.includes("<tg-button-row") && !HAS_TG_BTN_ROW_CI_RE.test(markdown))
	) {
		return markdown || "";
	}
	return callFormatterUnaryString("fast_enforce_max_buttons_per_row", markdown);
}

export function sanitizeUserEnvelopeNative(text: string): string {
	if (!text) return "";
	return callFormatterUnaryString("fast_sanitize_user_envelope", text).trim();
}

export function codeGraphJsonNative<T>(req: Record<string, unknown>): T | null {
	return callUnaryScratch(
		"fast_code_graph_json",
		JSON.stringify(req),
		(r) => readScratchJson<T | null>(r, null),
		null,
	);
}

export interface ParsedTelegramQuote {
	text: string;
	formatted_text: string;
	is_manual: boolean;
	position?: number | null;
	is_rich_message: boolean;
	is_external: boolean;
	external_origin?: string | null;
	external_message_id?: number | null;
}

export function extractQuoteFromMessageNative(message: unknown): ParsedTelegramQuote | null {
	if (!message || typeof message !== "object") return null;
	return callUnaryScratch(
		"fast_extract_quote_from_message",
		JSON.stringify(message),
		(r) => readScratchJson<ParsedTelegramQuote | null>(r, null),
		null,
	);
}
