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

const REASONING_TAGS = new Set([
	"think",
	"thought",
	"thinking",
	"reasoning",
	"antthinking",
	"thought_process",
	"richblockthinking",
]);

function parseReasoningTagAt(
	text: string,
	pos: number,
): { isClosing: boolean; name: string; end: number; isSelfClosing: boolean } | null {
	if (pos >= text.length || text.charCodeAt(pos) !== 60) return null;
	let i = pos + 1;
	const isClosing = i < text.length && text.charCodeAt(i) === 47;
	if (isClosing) i += 1;
	while (i < text.length) {
		const c = text.charCodeAt(i);
		if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) i += 1;
		else break;
	}
	const nameStart = i;
	while (i < text.length) {
		const c = text.charCodeAt(i);
		if (
			(c >= 48 && c <= 57) ||
			(c >= 65 && c <= 90) ||
			(c >= 97 && c <= 122) ||
			c === 95 ||
			c === 45
		) {
			i += 1;
		} else break;
	}
	const nameEnd = i;
	if (nameEnd === nameStart) return null;
	let isSelfClosing = false;
	while (i < text.length) {
		const c = text.charCodeAt(i);
		if (c === 60) return null;
		if (c === 62) {
			let prev = i - 1;
			while (prev >= nameEnd) {
				const pc = text.charCodeAt(prev);
				if (pc === 32 || pc === 9 || pc === 10 || pc === 12 || pc === 13) prev -= 1;
				else break;
			}
			isSelfClosing = prev >= nameEnd && text.charCodeAt(prev) === 47;
			return { isClosing, name: text.slice(nameStart, nameEnd), end: i + 1, isSelfClosing };
		}
		i += 1;
	}
	return null;
}

function cleanXmlTagsFallback(input: string): string {
	if (!input.includes("<")) return input;
	let out = "";
	let lastCopy = 0;
	let cursor = 0;
	while (cursor < input.length) {
		const open = input.indexOf("<", cursor);
		if (open === -1) break;
		const parsed = parseReasoningTagAt(input, open);
		if (parsed && REASONING_TAGS.has(parsed.name.toLowerCase())) {
			out += input.slice(lastCopy, open);
			if (parsed.isClosing || parsed.isSelfClosing) {
				cursor = parsed.end;
				lastCopy = cursor;
				continue;
			}
			let depth = 1;
			let scan = parsed.end;
			let closeEnd = -1;
			while (scan < input.length) {
				const nextLt = input.indexOf("<", scan);
				if (nextLt === -1) break;
				const sub = parseReasoningTagAt(input, nextLt);
				if (sub) {
					if (REASONING_TAGS.has(sub.name.toLowerCase())) {
						if (sub.isClosing) {
							depth -= 1;
							if (depth === 0) {
								closeEnd = sub.end;
								break;
							}
						} else if (!sub.isSelfClosing) {
							depth += 1;
						}
					}
					scan = sub.end;
					continue;
				}
				scan = nextLt + 1;
			}
			cursor = closeEnd !== -1 ? closeEnd : parsed.end;
			lastCopy = cursor;
			continue;
		}
		cursor = open + 1;
	}
	return lastCopy === 0 ? input : out + input.slice(lastCopy);
}

function matchFenceLine(line: string): { ch: number; count: number; after: number } | null {
	let spaces = 0;
	while (spaces < line.length && spaces < 3 && line.charCodeAt(spaces) === 32) spaces += 1;
	if (spaces >= line.length) return null;
	const ch = line.charCodeAt(spaces);
	if (ch !== 96 && ch !== 126) return null;
	let count = 0;
	while (spaces + count < line.length && line.charCodeAt(spaces + count) === ch) count += 1;
	return count >= 3 ? { ch, count, after: spaces + count } : null;
}

function repairMarkdownFallback(text: string): string {
	if (!text || (!text.includes("`") && !text.includes("~"))) return text;
	let out = "";
	let lastCopy = 0;
	let inFence: { ch: number; len: number } | null = null;
	let lineStart = 0;
	while (lineStart <= text.length) {
		const nl = text.indexOf("\n", lineStart);
		const lineEnd = nl === -1 ? text.length : nl;
		const lineNoCr = lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
		const line = text.slice(lineStart, lineNoCr);
		const fence = matchFenceLine(line);
		if (inFence) {
			if (fence && fence.ch === inFence.ch && fence.count >= inFence.len) {
				let onlyWs = true;
				for (let p = fence.after; p < line.length; p++) {
					const c = line.charCodeAt(p);
					if (c !== 32 && c !== 9) {
						onlyWs = false;
						break;
					}
				}
				if (onlyWs) inFence = null;
			}
		} else if (fence && (fence.ch === 126 || line.indexOf("`", fence.after) === -1)) {
			inFence = { ch: fence.ch, len: fence.count };
		} else if (line.includes("`")) {
			let j = 0;
			let hasUnclosedSingle = false;
			while (j < line.length) {
				if (line.charCodeAt(j) === 96) {
					let k = 0;
					while (j + k < line.length && line.charCodeAt(j + k) === 96) k += 1;
					let p = j + k;
					let closeEnd = -1;
					while (p < line.length) {
						if (line.charCodeAt(p) === 96) {
							let m = 0;
							while (p + m < line.length && line.charCodeAt(p + m) === 96) m += 1;
							if (m === k) {
								closeEnd = p + m;
								break;
							}
							p += m;
						} else p += 1;
					}
					if (closeEnd !== -1) {
						j = closeEnd;
						continue;
					}
					if (k === 1) hasUnclosedSingle = true;
					j += k;
					continue;
				}
				j += 1;
			}
			if (hasUnclosedSingle) {
				out += `${text.slice(lastCopy, lineNoCr)}\``;
				lastCopy = lineNoCr;
			}
		}
		if (nl === -1) break;
		lineStart = nl + 1;
	}
	if (inFence) {
		out += text.slice(lastCopy);
		if (!text.endsWith("\n")) out += "\n";
		return `${out}${String.fromCharCode(inFence.ch).repeat(inFence.len)}\n`;
	}
	return lastCopy === 0 ? text : out + text.slice(lastCopy);
}

const HTML_TABLE_FALLBACK_RE = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
const HTML_TR_FALLBACK_RE = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
const HTML_CELL_FALLBACK_RE = /<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
const HTML_CHECKLIST_LI_FALLBACK_RE = /<li\s+checkbox(\s+checked)?[^>]*>([\s\S]*?)<\/li>/gi;
const HTML_CHECKLIST_WRAP_FALLBACK_RE = /<\/?tg-checklist[^>]*>/gi;
const HTML_CHECK_START_FALLBACK_RE = /<(?:table|tg-checklist)[\s>]|<li\s+checkbox/i;
const HTML_STRIP_ANY_TAG_RE = /<[^>]+>/g;

function repairHtmlFallback(html: string): string {
	if (!html || !html.includes("<")) return html;
	let s = html;
	if (HTML_CHECK_START_FALLBACK_RE.test(s)) {
		if (/<table/i.test(s)) {
			s = s.replace(HTML_TABLE_FALLBACK_RE, (_, inner: string) => {
				const rows: string[] = [];
				for (const tr of inner.matchAll(HTML_TR_FALLBACK_RE)) {
					const cells = [...(tr[1] ?? "").matchAll(HTML_CELL_FALLBACK_RE)].map((c) =>
						(c[1] ?? "").replace(HTML_STRIP_ANY_TAG_RE, "").trim(),
					);
					if (cells.length > 0) rows.push(cells.join(" │ "));
				}
				return rows.length === 0 ? "" : `<pre><code>${rows.join("\n")}</code></pre>`;
			});
		}
		if (/<tg-checklist/i.test(s) || /<li\s+checkbox/i.test(s)) {
			s = s
				.replace(HTML_CHECKLIST_LI_FALLBACK_RE, (_, checked, body) =>
					`${checked ? "✓" : "○"} ${String(body ?? "").trim()}`,
				)
				.replace(HTML_CHECKLIST_WRAP_FALLBACK_RE, "");
		}
	}
	const stack: string[] = [];
	let out = "";
	let modified = s !== html;
	let lastIdx = 0;
	let i = 0;
	while (i < s.length) {
		if (s.charCodeAt(i) !== 60) {
			i += 1;
			continue;
		}
		const tagStart = i;
		i += 1;
		const isClosing = i < s.length && s.charCodeAt(i) === 47;
		if (isClosing) i += 1;
		const nameStart = i;
		if (nameStart >= s.length) break;
		const fc = s.charCodeAt(nameStart);
		if (!((fc >= 65 && fc <= 90) || (fc >= 97 && fc <= 122))) {
			i = tagStart + 1;
			continue;
		}
		while (i < s.length) {
			const c = s.charCodeAt(i);
			if (
				(c >= 48 && c <= 57) ||
				(c >= 65 && c <= 90) ||
				(c >= 97 && c <= 122) ||
				c === 95 ||
				c === 45
			) {
				i += 1;
			} else break;
		}
		const nameEnd = i;
		if (
			i >= s.length ||
			(s.charCodeAt(i) !== 62 && s.charCodeAt(i) !== 47 && s.charCodeAt(i) > 32)
		) {
			i = tagStart + 1;
			continue;
		}
		let isSelfClosing = false;
		let tagFound = false;
		while (i < s.length) {
			const c = s.charCodeAt(i);
			if (c === 60) break;
			if (c === 62) {
				let prev = i - 1;
				while (prev >= nameEnd && s.charCodeAt(prev) <= 32) prev -= 1;
				isSelfClosing = prev >= nameEnd && s.charCodeAt(prev) === 47;
				tagFound = true;
				i += 1;
				break;
			}
			i += 1;
		}
		if (!tagFound) {
			i = tagStart + 1;
			continue;
		}
		const lower = s.slice(nameStart, nameEnd).toLowerCase();
		if (!ALLOWED_TELEGRAM_TAGS.has(lower)) {
			out += s.slice(lastIdx, tagStart);
			lastIdx = i;
			modified = true;
			continue;
		}
		if (isClosing) {
			const pos = stack.lastIndexOf(lower);
			if (pos === -1) {
				out += s.slice(lastIdx, tagStart);
				lastIdx = i;
				modified = true;
			} else if (pos === stack.length - 1) {
				stack.pop();
			} else {
				out += s.slice(lastIdx, tagStart);
				for (let k = stack.length - 1; k >= pos; k--) {
					out += `</${stack[k]}>`;
				}
				stack.length = pos;
				lastIdx = i;
				modified = true;
			}
		} else if (!isSelfClosing) {
			stack.push(lower);
		}
	}
	if (!modified && stack.length === 0) return html;
	out += s.slice(lastIdx);
	for (let k = stack.length - 1; k >= 0; k--) {
		out += `</${stack[k]}>`;
	}
	return out;
}

function countTokensBytesFallback(text: string): number {
	const bytes = sharedTextEncoder.encode(text);
	if (bytes.length === 0) return 0;
	let tokens = 0;
	let i = 0;
	while (i < bytes.length) {
		const b = bytes[i]!;
		if (b === 32 || b === 9 || b === 10 || b === 12 || b === 13) {
			const start = i;
			let newlines = b === 10 ? 1 : 0;
			i += 1;
			while (i < bytes.length) {
				const nb = bytes[i]!;
				if (nb !== 32 && nb !== 9 && nb !== 10 && nb !== 12 && nb !== 13) break;
				if (nb === 10) newlines += 1;
				i += 1;
			}
			const wsLen = i - start;
			if (newlines > 0) tokens += Math.ceil(newlines / 2);
			else if (wsLen >= 4) tokens += Math.floor(wsLen / 4);
			continue;
		}
		if ((b >= 65 && b <= 90) || (b >= 97 && b <= 122)) {
			const start = i;
			i += 1;
			while (i < bytes.length) {
				const nb = bytes[i]!;
				if (!((nb >= 65 && nb <= 90) || (nb >= 97 && nb <= 122))) break;
				i += 1;
			}
			tokens += Math.ceil((i - start) / 5);
			continue;
		}
		if (b >= 48 && b <= 57) {
			const start = i;
			i += 1;
			while (i < bytes.length && bytes[i]! >= 48 && bytes[i]! <= 57) i += 1;
			tokens += Math.ceil((i - start) / 3);
			continue;
		}
		const isAsciiPunct = (c: number) =>
			(c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126);
		if (isAsciiPunct(b)) {
			const start = i;
			i += 1;
			while (i < bytes.length && isAsciiPunct(bytes[i]!)) i += 1;
			tokens += Math.ceil((i - start) / 2);
			continue;
		}
		if (b < 0x80) {
			i += 1;
			tokens += 1;
			continue;
		}
		const start = i;
		i += 1;
		while (i < bytes.length && bytes[i]! >= 0x80) i += 1;
		tokens += Math.max(1, Math.ceil((i - start) / 4));
	}
	return Math.max(1, tokens);
}

export function fastCleanXmlTags(text: string): string {
	if (!text?.includes("<")) return text || "";
	const ffi = loadUnifiedFfi();
	return (ffi ? invokeNative(ffi.symbols.fast_clean_xml_tags, text) : null) ?? cleanXmlTagsFallback(text);
}

export function fastRepairMarkdown(text: string): string {
	if (!text || (!text.includes("`") && !text.includes("~"))) return text || "";
	const ffi = loadUnifiedFfi();
	return (ffi ? invokeNative(ffi.symbols.fast_repair_markdown, text) : null) ?? repairMarkdownFallback(text);
}

export function fastRepairHtml(html: string): string {
	if (!html?.includes("<")) return html || "";
	const ffi = loadUnifiedFfi();
	return (ffi ? invokeNative(ffi.symbols.fast_repair_html, html) : null) ?? repairHtmlFallback(html);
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
	return countTokensBytesFallback(text);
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

const SPLIT_CLEAN_CUT_RE =
	/<\/(?:p|blockquote|pre|code|details|summary|aside|footer|table|tr|tg-button-row)>\n?/gi;
const SPLIT_HTML_TAG_RE = /<\/?([a-zA-Z0-9_-]+)(?:\s+[^>]*)?>/g;
const ALLOWED_SPLIT_TAGS = new Set([
	"b",
	"i",
	"u",
	"s",
	"a",
	"em",
	"tr",
	"td",
	"pre",
	"ins",
	"del",
	"code",
	"aside",
	"table",
	"strong",
	"strike",
	"footer",
	"details",
	"summary",
	"tg-emoji",
	"tg-button",
	"blockquote",
	"tg-spoiler",
	"tg-thinking",
	"tg-button-row",
]);

function adjustSurrogateLimit(s: string, limit: number): number {
	if (limit <= 0 || limit >= s.length) return Math.min(Math.max(0, limit), s.length);
	const prev = s.charCodeAt(limit - 1);
	const curr = s.charCodeAt(limit);
	return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff ? limit - 1 : limit;
}

function firstCodePointEnd(s: string): number {
	if (s.length === 0) return 0;
	const c = s.charCodeAt(0);
	return c >= 0xd800 && c <= 0xdbff && s.length > 1 ? 2 : 1;
}

function splitMessageFallbackCore(text: string): string[] {
	const MAX = 4000;
	if (text.length <= MAX) return [text];
	const chunks: string[] = [];
	let remaining = text;
	const half = Math.floor(MAX / 2);
	while (remaining.length > 0) {
		if (remaining.length <= MAX) {
			chunks.push(remaining);
			break;
		}
		const maxIdx = adjustSurrogateLimit(remaining, MAX);
		let cut = remaining.lastIndexOf("\n", maxIdx);
		if (cut < half) cut = remaining.lastIndexOf(" ", maxIdx);
		if (cut < half) cut = maxIdx;
		const safeCut = adjustSurrogateLimit(remaining, Math.max(firstCodePointEnd(remaining), cut));
		const finalCut = safeCut === 0 ? firstCodePointEnd(remaining) : safeCut;
		chunks.push(remaining.slice(0, finalCut));
		remaining = remaining.slice(finalCut).trimStart();
	}
	return chunks;
}

function openTagStartBefore(s: string, pos: number): number {
	const open = s.lastIndexOf("<", pos - 1);
	if (open === -1) return -1;
	const close = s.lastIndexOf(">", pos - 1);
	return open > close ? open : -1;
}

function rfindOutsideHtmlTag(s: string, limit: number, delim: string): number {
	let cursor = limit;
	while (cursor > 0) {
		const pos = s.lastIndexOf(delim, cursor - 1);
		if (pos === -1) return -1;
		const open = openTagStartBefore(s, pos);
		if (open !== -1) {
			cursor = open;
			continue;
		}
		return pos;
	}
	return -1;
}

function extractOpenTagName(openTag: string): string {
	let i = openTag.startsWith("<") ? 1 : 0;
	const start = i;
	while (i < openTag.length) {
		const c = openTag.charCodeAt(i);
		if (
			(c >= 48 && c <= 57) ||
			(c >= 65 && c <= 90) ||
			(c >= 97 && c <= 122) ||
			c === 95 ||
			c === 45
		) {
			i += 1;
		} else break;
	}
	return openTag.slice(start, i);
}

function computeSplitSuffix(slice: string, openStack: readonly string[]): { suffix: string; stack: string[] } {
	const stack = [...openStack];
	SPLIT_HTML_TAG_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = SPLIT_HTML_TAG_RE.exec(slice)) !== null) {
		const fullTag = m[0];
		const tagName = m[1] ?? "";
		if (!ALLOWED_SPLIT_TAGS.has(tagName.toLowerCase())) continue;
		if (fullTag.startsWith("</")) {
			const lower = tagName.toLowerCase();
			for (let i = stack.length - 1; i >= 0; i--) {
				if (extractOpenTagName(stack[i]!).toLowerCase() === lower) {
					stack.splice(i, 1);
					break;
				}
			}
		} else if (!fullTag.endsWith("/>")) {
			stack.push(fullTag);
		}
	}
	let suffix = "";
	for (let i = stack.length - 1; i >= 0; i--) {
		suffix += `</${extractOpenTagName(stack[i]!).toLowerCase()}>`;
	}
	return { suffix, stack };
}

function findHtmlCutPoint(remaining: string, budget: number): number {
	const budgetIdx = adjustSurrogateLimit(remaining, budget);
	if (budgetIdx <= 0) return firstCodePointEnd(remaining);
	const minAccept = Math.floor(budget / 3);
	const openBefore = openTagStartBefore(remaining, budgetIdx);
	const safeLimit = openBefore > 0 ? openBefore : budgetIdx;

	SPLIT_CLEAN_CUT_RE.lastIndex = 0;
	let lastCleanEnd = -1;
	let m: RegExpExecArray | null;
	while ((m = SPLIT_CLEAN_CUT_RE.exec(remaining.slice(0, safeLimit))) !== null) {
		lastCleanEnd = m.index + m[0].length;
	}
	if (lastCleanEnd > minAccept) return lastCleanEnd;

	const tagBoundary =
		safeLimit < remaining.length &&
		remaining.charCodeAt(safeLimit - 1) === 62 &&
		remaining.charCodeAt(safeLimit) === 60
			? safeLimit
			: (() => {
					const idx = remaining.slice(0, safeLimit).lastIndexOf("><");
					return idx !== -1 ? idx + 1 : -1;
				})();
	if (tagBoundary > minAccept) return tagBoundary;

	const nlPos = rfindOutsideHtmlTag(remaining, safeLimit, "\n");
	if (nlPos > minAccept) return nlPos + 1;

	const spPos = rfindOutsideHtmlTag(remaining, safeLimit, " ");
	if (spPos > minAccept) return spPos + 1;

	let hardCut = budgetIdx;
	const unclosed = openTagStartBefore(remaining, hardCut);
	if (unclosed !== -1) hardCut = unclosed;
	const amp = remaining.lastIndexOf("&", Math.max(0, hardCut - 1));
	if (amp !== -1 && hardCut - amp <= 10) {
		const semi = remaining.indexOf(";", amp);
		if (semi === -1 || semi >= hardCut) hardCut = amp;
	}
	if (hardCut <= 0) {
		if (remaining.startsWith("<")) {
			const close = remaining.indexOf(">");
			if (close !== -1) return close + 1;
		}
		return Math.max(budgetIdx, firstCodePointEnd(remaining));
	}
	return adjustSurrogateLimit(remaining, hardCut);
}

function splitTelegramHtmlFallback(html: string, maxLen: number): string[] {
	if (!html) return [];
	if (html.length <= maxLen) return [repairHtmlFallback(html)];
	const chunks: string[] = [];
	let remaining = html.trim();
	let openStack: string[] = [];
	const minCut = maxLen >= 100 ? 50 : 1;
	const backoff = maxLen >= 100 ? 50 : 1;

	while (remaining.length > 0) {
		const prefix = openStack.join("");
		if (prefix.length + remaining.length <= maxLen) {
			chunks.push(repairHtmlFallback(prefix + remaining));
			break;
		}
		const estSuffix = openStack.reduce((sum, t) => sum + extractOpenTagName(t).length + 3, 0);
		const effMin = prefix.length + estSuffix + minCut > maxLen ? 1 : minCut;
		const avail = Math.max(effMin, maxLen - prefix.length - estSuffix);
		let cut = findHtmlCutPoint(remaining, avail);
		let { suffix, stack: newStack } = computeSplitSuffix(remaining.slice(0, cut), openStack);
		let lastCut = cut;

		while (prefix.length + cut + suffix.length > maxLen && cut > effMin) {
			const excess = prefix.length + cut + suffix.length - maxLen;
			let cand = Math.max(effMin, cut - excess);
			cut = findHtmlCutPoint(remaining, cand);
			if (cut >= lastCut) {
				cand = Math.max(effMin, cand - backoff);
				let fb = adjustSurrogateLimit(remaining, cand);
				const openFb = openTagStartBefore(remaining, fb);
				if (openFb > 0) fb = openFb;
				else if (openFb === 0) break;
				cut = Math.min(cut, fb);
				if (cut >= lastCut) {
					const forced = Math.max(firstCodePointEnd(remaining), lastCut - backoff);
					let forcedIdx = adjustSurrogateLimit(remaining, forced);
					const openForced = openTagStartBefore(remaining, forcedIdx);
					if (openForced > 0) forcedIdx = openForced;
					else if (openForced === 0) break;
					cut = forcedIdx;
					if (cut >= lastCut) break;
				}
			}
			cut = Math.max(firstCodePointEnd(remaining), cut);
			lastCut = cut;
			const next = computeSplitSuffix(remaining.slice(0, cut), openStack);
			suffix = next.suffix;
			newStack = next.stack;
		}

		const safeCut = Math.max(firstCodePointEnd(remaining), adjustSurrogateLimit(remaining, cut));
		const finalSlice = remaining.slice(0, safeCut);
		if (safeCut !== cut) {
			const next = computeSplitSuffix(finalSlice, openStack);
			suffix = next.suffix;
			newStack = next.stack;
		}
		const insidePre = newStack.some((t) => extractOpenTagName(t).toLowerCase() === "pre");
		remaining = insidePre ? remaining.slice(safeCut) : remaining.slice(safeCut).trimStart();
		openStack = newStack;
		chunks.push(repairHtmlFallback(prefix + finalSlice + suffix));
	}
	return chunks;
}

export function splitTelegramHtmlNative(html: string, maxLen: number): string[] {
	const limit = Math.max(1, Math.floor(maxLen));
	const ffi = loadUnifiedFfi();
	if (ffi && typeof ffi.symbols.fast_split_telegram_html === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(html);
			sharedOutLenBuf[0] = 0n;
			const resPtr = ffi.symbols.fast_split_telegram_html(ptrVal, len, limit, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			const parsed = readScratchJson<string[] | null>(resPtr, null);
			if (parsed !== null) return parsed;
		} catch {}
	}
	return splitTelegramHtmlFallback(html, limit);
}

export function splitMessageNative(text: string): string[] {
	const ffi = loadUnifiedFfi();
	if (ffi && typeof ffi.symbols.fast_split_message === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(text);
			sharedOutLenBuf[0] = 0n;
			const resPtr = ffi.symbols.fast_split_message(ptrVal, len, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			const parsed = readScratchJson<string[] | null>(resPtr, null);
			if (parsed !== null) return parsed;
		} catch {}
	}
	return text ? splitMessageFallbackCore(text) : [];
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

const NON_IMAGE_EXTENSIONS_SET = new Set([
	"html", "htm", "php", "jsp", "asp", "aspx", "pdf", "mp4", "mov", "avi", "mkv", "webm", "mp3",
	"wav", "ogg", "flac", "m4a", "zip", "tar", "gz", "7z", "rar", "bz2", "xz", "exe", "dmg", "pkg",
	"deb", "rpm", "apk", "iso", "json", "xml", "txt", "csv", "tsv", "doc", "docx", "xls", "xlsx",
	"ppt", "pptx",
]);
const IMAGE_EXTENSIONS_SET = new Set(["jpg", "jpeg", "png", "webp", "gif", "bmp", "svg", "ico"]);
const DANGEROUS_SCHEME_RE = /^(?:javascript|file|data|vbscript|about|blob):/i;
const HAS_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:javascript|file|data|vbscript|about|blob|mailto|tel):)/i;
const BARE_DOMAIN_RE = /^(?:www\.|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:\/.*)?$/i;
const LOCALHOST_BARE_RE = /^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/.*)?$/i;
const STRICT_TG_BUTTON_URI_RE =
	/^tg:\/\/(?:resolve\?domain=[a-z0-9_]{3,}(?:&[a-z0-9_]+=[a-z0-9_.-]+)*|join\?invite=[a-z0-9_-]+|addstickers\?set=[a-z0-9_]+|openmessage\?user_id=\d+&message_id=\d+)$/i;
const TLD_FALLBACK_RE = /^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i;
const HOST_LABEL_FALLBACK_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV4_CANDIDATE_FALLBACK_RE = /^\d+(?:\.\d+){3}$/;
const INVISIBLE_URL_UNICODE_RE = /[\u200B\u200D-\u200F\u202A-\u202E\u2060\uFEFF]/g;
const FORBIDDEN_BTN_CHARS_RE = /[<>{}[\]]/;
const BUTTON_URL_MAX_LEN = 2048;

function decodeHtmlEntitiesLoopFallback(input: string): string {
	let prev = input;
	for (let pass = 0; pass < 3; pass++) {
		if (!prev.includes("&")) break;
		const next = prev
			.replace(/&amp;/gi, "&")
			.replace(/&quot;/gi, '"')
			.replace(/&apos;/gi, "'")
			.replace(/&lt;/gi, "<")
			.replace(/&gt;/gi, ">")
			.replace(/&#(x[0-9a-f]{1,6}|[0-9]{1,7});/gi, (full, body: string) => {
				const isHex = body.charCodeAt(0) === 120 || body.charCodeAt(0) === 88;
				const code = Number.parseInt(isHex ? body.slice(1) : body, isHex ? 16 : 10);
				if (code >= 1 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
					return String.fromCodePoint(code);
				}
				return full;
			});
		if (next === prev) break;
		prev = next;
	}
	return prev;
}

function hasControlCharFallback(s: string): boolean {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c <= 0x1f || c === 0x7f) return true;
	}
	return false;
}

function isPrivateOrReservedIpv4Fallback(host: string): boolean {
	const parts = host.split(".");
	if (parts.length !== 4) return false;
	const nums: number[] = [];
	for (const p of parts) {
		if (!p || (p.length > 1 && p.startsWith("0"))) return true;
		const n = Number(p);
		if (!Number.isInteger(n) || n < 0 || n > 255) return true;
		nums.push(n);
	}
	const [a, b] = nums as [number, number, number, number];
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		a >= 224
	);
}

function isValidPublicHttpHostnameFallback(hostname: string): boolean {
	const host = hostname.trim().toLowerCase();
	if (
		!host ||
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host.startsWith(".") ||
		host.endsWith(".") ||
		host.includes("..") ||
		!host.includes(".") ||
		host.includes(":") ||
		host.startsWith("[") ||
		host.endsWith("]")
	) {
		return false;
	}
	if (IPV4_CANDIDATE_FALLBACK_RE.test(host)) {
		return !isPrivateOrReservedIpv4Fallback(host);
	}
	const labels = host.split(".");
	const tld = labels.pop() ?? "";
	if (!TLD_FALLBACK_RE.test(tld)) return false;
	return labels.every((l) => HOST_LABEL_FALLBACK_RE.test(l));
}

function isLikelyImageUrlFallback(url: string): boolean {
	const trimmed = (url || "").trim();
	if (!trimmed || trimmed.startsWith("//")) return false;
	if (trimmed.startsWith("/")) {
		const path = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
		const dot = path.lastIndexOf(".");
		if (dot === -1) return false;
		const ext = path.slice(dot + 1).toLowerCase();
		return !NON_IMAGE_EXTENSIONS_SET.has(ext) && IMAGE_EXTENSIONS_SET.has(ext);
	}
	if (!/^https?:\/\//i.test(trimmed)) return false;
	try {
		const parsed = new URL(trimmed);
		if (!isValidPublicHttpHostnameFallback(parsed.hostname)) return false;
		const pathname = parsed.pathname.toLowerCase();
		const dot = pathname.lastIndexOf(".");
		if (dot !== -1 && NON_IMAGE_EXTENSIONS_SET.has(pathname.slice(dot + 1))) return false;
		return true;
	} catch {
		return false;
	}
}

function sanitizeUrlFallback(rawUrl: string): string | null {
	const trimmed = decodeHtmlEntitiesLoopFallback(rawUrl)
		.replace(INVISIBLE_URL_UNICODE_RE, "")
		.trim();
	if (!trimmed || DANGEROUS_SCHEME_RE.test(trimmed)) return null;
	const candidate = HAS_SCHEME_RE.test(trimmed)
		? trimmed
		: BARE_DOMAIN_RE.test(trimmed) || LOCALHOST_BARE_RE.test(trimmed)
			? `https://${trimmed}`
			: "";
	if (!candidate) return null;
	if (/^(?:tg|ton):\/\//i.test(candidate)) {
		if (
			hasControlCharFallback(candidate) ||
			FORBIDDEN_BTN_CHARS_RE.test(candidate) ||
			candidate.includes('"') ||
			/\s/.test(candidate)
		) {
			return null;
		}
		return candidate;
	}
	if (!/^https?:\/\//i.test(candidate)) return null;
	try {
		const parsed = new URL(candidate);
		if (!parsed.hostname || (!parsed.hostname.includes(".") && parsed.hostname !== "localhost")) {
			return null;
		}
		const href = parsed.href;
		if (
			parsed.pathname === "/" &&
			!parsed.search &&
			!parsed.hash &&
			!candidate.endsWith("/") &&
			href.endsWith("/")
		) {
			return href.slice(0, -1);
		}
		return href;
	} catch {
		return null;
	}
}

function sanitizeButtonUrlFallback(rawUrl: string): string | null {
	const unescaped = decodeHtmlEntitiesLoopFallback(rawUrl)
		.replace(INVISIBLE_URL_UNICODE_RE, "")
		.trim();
	if (!unescaped || unescaped.length > BUTTON_URL_MAX_LEN) return null;
	if (hasControlCharFallback(unescaped) || FORBIDDEN_BTN_CHARS_RE.test(unescaped)) return null;
	if (/^ton:\/\//i.test(unescaped)) return null;
	if (/^tg:\/\//i.test(unescaped)) {
		return STRICT_TG_BUTTON_URI_RE.test(unescaped) ? unescaped : null;
	}
	const normalized = sanitizeUrlFallback(unescaped);
	if (!normalized || normalized.length > BUTTON_URL_MAX_LEN || !/^https?:\/\//i.test(normalized)) {
		return null;
	}
	try {
		const parsed = new URL(normalized);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		if (parsed.username || parsed.password || parsed.port === "0") return null;
		if (!isValidPublicHttpHostnameFallback(parsed.hostname)) return null;
		const canonical = parsed.href;
		if (
			canonical.length > BUTTON_URL_MAX_LEN ||
			hasControlCharFallback(canonical) ||
			FORBIDDEN_BTN_CHARS_RE.test(canonical) ||
			/\s/.test(canonical)
		) {
			return null;
		}
		return canonical;
	} catch {
		return null;
	}
}

export function sanitizeNativeCopyButtonsNative(text: string): string {
	if (!text || !text.includes("<") || (!text.includes("<tg-button") && !HAS_TG_BTN_CI_RE.test(text))) {
		return text || "";
	}
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.fast_sanitize_native_copy_buttons;
	if (typeof fn === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(text);
			sharedOutLenBuf[0] = 0n;
			const resPtr = fn(ptrVal, len, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			return readScratchStringOrUnchanged(resPtr, text);
		} catch {}
	}
	const cleaned = text
		.replace(/<tg-button((?:\s[^>]*)?)>([\s\S]*?)<\/tg-button>/gi, (_, rawAttrs: string, label: string) => {
			const attrs = rawAttrs.replace(/(^|\s)copy_text(?=\s*=)/gi, "$1text");
			const copyMatch = /(?:^|\s)text\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
			if (copyMatch) {
				const val = decodeHtmlEntitiesLoopFallback(copyMatch[1] ?? copyMatch[2] ?? copyMatch[3] ?? "").trim();
				if (!val || [...val].length > 256) return "";
			}
			const cbMatch = /(?:^|\s)(?:data|callback_data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
			if (cbMatch) {
				const cb = decodeHtmlEntitiesLoopFallback(cbMatch[1] ?? cbMatch[2] ?? cbMatch[3] ?? "").trim();
				if (!cb || Buffer.byteLength(cb, "utf-8") > 64) return "";
			}
			return `<tg-button${attrs}>${label}</tg-button>`;
		})
		.replace(/<tg-button-row\b[^>]*>\s*<\/tg-button-row>/gi, "");
	return enforceMaxButtonsPerRowFallback(cleaned);
}

export function sanitizeButtonUrlNative(rawUrl: string): string | null {
	const ffi = loadUnifiedFfi();
	if (ffi && typeof ffi.symbols.fast_sanitize_button_url === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(rawUrl);
			sharedOutLenBuf[0] = 0n;
			const resPtr = ffi.symbols.fast_sanitize_button_url(ptrVal, len, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			return readScratchOptionalString(resPtr);
		} catch {}
	}
	return sanitizeButtonUrlFallback(rawUrl);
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
	if (!hostname) return false;
	const ffi = loadUnifiedFfi();
	if (ffi && typeof ffi.symbols.fast_is_valid_public_http_hostname === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(hostname);
			const res = ffi.symbols.fast_is_valid_public_http_hostname(ptrVal, len) !== 0;
			keepAlive(buf);
			return res;
		} catch {}
	}
	return isValidPublicHttpHostnameFallback(hostname);
}

export function isLikelyImageUrlNative(url: string): boolean {
	const ffi = loadUnifiedFfi();
	if (ffi && typeof ffi.symbols.fast_is_likely_image_url === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(url);
			const res = ffi.symbols.fast_is_likely_image_url(ptrVal, len) !== 0;
			keepAlive(buf);
			return res;
		} catch {}
	}
	return isLikelyImageUrlFallback(url);
}

export function sanitizeUrlNative(rawUrl: string): string | null {
	const ffi = loadUnifiedFfi();
	if (ffi && typeof ffi.symbols.fast_sanitize_url === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(rawUrl);
			sharedOutLenBuf[0] = 0n;
			const resPtr = ffi.symbols.fast_sanitize_url(ptrVal, len, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			return readScratchOptionalString(resPtr);
		} catch {}
	}
	return sanitizeUrlFallback(rawUrl);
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
	const trimmed = (html || "").trim();
	if (!trimmed) return "";
	const min = Math.max(0, Math.floor(minLength));
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.fast_format_conditional_expandable_quote;
	if (typeof fn === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(trimmed);
			sharedOutLenBuf[0] = 0n;
			const resPtr = fn(ptrVal, len, min, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			return readScratchStringOrUnchanged(resPtr, trimmed);
		} catch {}
	}
	if (trimmed.startsWith("<blockquote expandable>") && trimmed.endsWith("</blockquote>")) {
		return trimmed;
	}
	const textContent = trimmed.replace(/<[^>]*>/g, "").trim();
	const lineCount = textContent.split("\n").length - 1;
	if ([...textContent].length < min && lineCount < 3) return trimmed;
	return `<blockquote expandable>${trimmed}</blockquote>`;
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

function enforceMaxButtonsPerRowFallback(markdown: string): string {
	return markdown.replace(
		/<tg-button-row\b[^>]*>([\s\S]*?)<\/tg-button-row>/gi,
		(full, inner: string) => {
			const btns = inner.match(/<tg-button\b[^>]*>[\s\S]*?<\/tg-button>/gi);
			if (!btns || btns.length <= 8) return full;
			const rows: string[] = [];
			for (let i = 0; i < btns.length; i += 8) {
				rows.push(`<tg-button-row>${btns.slice(i, i + 8).join("")}</tg-button-row>`);
			}
			return rows.join("\n");
		},
	);
}

export function enforceMaxButtonsPerRowNative(markdown: string): string {
	if (
		!markdown ||
		!markdown.includes("<") ||
		(!markdown.includes("<tg-button-row") && !HAS_TG_BTN_ROW_CI_RE.test(markdown))
	) {
		return markdown || "";
	}
	const ffi = loadUnifiedFfi();
	const fn = ffi?.symbols?.fast_enforce_max_buttons_per_row;
	if (typeof fn === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(markdown);
			sharedOutLenBuf[0] = 0n;
			const resPtr = fn(ptrVal, len, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			return readScratchStringOrUnchanged(resPtr, markdown);
		} catch {}
	}
	return enforceMaxButtonsPerRowFallback(markdown);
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

const QUOTE_MAX_RICH_DEPTH = 128;

function isQuoteRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function renderQuoteRichTextFallback(node: unknown, depth = 0): string {
	if (depth >= QUOTE_MAX_RICH_DEPTH || node === null || node === undefined) return "";
	if (typeof node === "string") return node;
	if (Array.isArray(node)) {
		return node.map((item) => renderQuoteRichTextFallback(item, depth + 1)).join("");
	}
	if (!isQuoteRecord(node)) return "";
	const inner = renderQuoteRichTextFallback(node.text, depth + 1);
	const type = typeof node.type === "string" ? node.type.toLowerCase() : "";
	switch (type) {
		case "bold":
			return `**${inner}**`;
		case "italic":
			return `*${inner}*`;
		case "underline":
			return `__${inner}__`;
		case "strikethrough":
			return `~~${inner}~~`;
		case "spoiler":
			return `||${inner}||`;
		case "code":
			return `\`${inner}\``;
		case "pre":
			return node.language
				? `\`\`\`${String(node.language)}\n${inner}\n\`\`\``
				: `\`\`\`\n${inner}\n\`\`\``;
		case "url":
		case "text_link":
			return node.url ? `[${inner}](${String(node.url)})` : inner;
		case "marked":
			return `==${inner}==`;
		case "mathematical_expression":
		case "math": {
			const expr =
				typeof node.expression === "string" && node.expression ? node.expression : inner;
			return `$${expr}$`;
		}
		case "superscript":
			return `^(${inner})`;
		case "subscript":
			return `~(${inner})`;
		default:
			if (inner) return inner;
			if (typeof node.value === "string") return node.value;
			if (typeof node.body === "string") return node.body;
			return "";
	}
}

function applyQuoteEntitiesFallback(text: string, entities: readonly unknown[]): string {
	if (!text || entities.length === 0) return text;
	const valid = entities
		.filter((e): e is Record<string, unknown> => isQuoteRecord(e) && typeof e.type === "string" && typeof e.offset === "number" && typeof e.length === "number")
		.sort((a, b) => (a.offset as number) - (b.offset as number) || (b.length as number) - (a.length as number));
	let out = "";
	let last = 0;
	for (const e of valid) {
		const offset = Math.trunc(e.offset as number);
		const length = Math.trunc(e.length as number);
		if (offset < last) continue;
		if (offset > last) out += text.slice(last, offset);
		const end = offset + length;
		const span = text.slice(offset, end);
		switch (e.type) {
			case "bold":
				out += `**${span}**`;
				break;
			case "italic":
				out += `*${span}*`;
				break;
			case "code":
				out += `\`${span}\``;
				break;
			case "pre":
				out += e.language ? `\`\`\`${String(e.language)}\n${span}\n\`\`\`` : `\`\`\`\n${span}\n\`\`\``;
				break;
			case "underline":
				out += `__${span}__`;
				break;
			case "strikethrough":
				out += `~~${span}~~`;
				break;
			case "spoiler":
				out += `||${span}||`;
				break;
			case "text_link":
				out += e.url ? `[${span}](${String(e.url)})` : span;
				break;
			default:
				out += span;
				break;
		}
		last = end;
	}
	if (last < text.length) out += text.slice(last);
	return out;
}

function formatQuoteOriginFallback(ext: Record<string, unknown>): string {
	const origin = isQuoteRecord(ext.origin) ? ext.origin : undefined;
	const sender = origin && isQuoteRecord(origin.sender_user) ? origin.sender_user : undefined;
	if (sender) {
		const name = [sender.first_name, sender.last_name]
			.filter((x): x is string => Boolean(x))
			.join(" ");
		const uname = sender.username ? String(sender.username) : "";
		const label = name || uname || "User";
		return uname ? `User ${label} (@${uname})` : `User ${label}`;
	}
	if (origin?.sender_user_name) return `User ${String(origin.sender_user_name)}`;
	const chat =
		(origin && isQuoteRecord(origin.chat) ? origin.chat : undefined) ??
		(isQuoteRecord(ext.chat) ? ext.chat : undefined);
	if (chat?.title) {
		const chatType = chat.type ? String(chat.type) : "Chat";
		return chat.username
			? `${chatType}: "${String(chat.title)}" (@${String(chat.username)})`
			: `${chatType}: "${String(chat.title)}"`;
	}
	return "External Source";
}

function extractQuoteFromMessageFallback(message: unknown): ParsedTelegramQuote | null {
	if (!isQuoteRecord(message)) return null;
	const ext = message.external_reply;
	const rawQuote =
		message.quote ?? (isQuoteRecord(ext) ? ext.quote : undefined);
	if (!rawQuote && !ext) return null;
	const isExternal = Boolean(ext);
	const extObj = isQuoteRecord(ext) ? ext : undefined;
	const originObj = extObj && isQuoteRecord(extObj.origin) ? extObj.origin : undefined;
	const externalOrigin = isExternal && extObj ? formatQuoteOriginFallback(extObj) : null;
	const rawExtMsgId = extObj?.message_id ?? originObj?.message_id;
	const externalMessageId =
		typeof rawExtMsgId === "number" && Number.isFinite(rawExtMsgId)
			? Math.trunc(rawExtMsgId)
			: null;
	if (!rawQuote || !isQuoteRecord(rawQuote)) {
		return isExternal
			? {
					text: "",
					formatted_text: "",
					is_manual: false,
					position: null,
					is_rich_message: false,
					is_external: true,
					external_origin: externalOrigin,
					external_message_id: externalMessageId,
				}
			: null;
	}
	const plainText = rawQuote.text ? String(rawQuote.text).trim() : "";
	const richTexts = rawQuote.rich_texts;
	const isRich = Array.isArray(richTexts) && richTexts.length > 0;
	let formatted = isRich ? renderQuoteRichTextFallback(richTexts).trim() : "";
	if (!formatted && plainText) {
		formatted = Array.isArray(rawQuote.entities)
			? applyQuoteEntitiesFallback(plainText, rawQuote.entities)
			: plainText;
	}
	if (!formatted) formatted = plainText;
	const finalText = plainText || formatted.replace(/[*_~`|#]/g, "");
	if (!finalText && !formatted && !isExternal) return null;
	return {
		text: finalText,
		formatted_text: formatted || finalText,
		is_manual: typeof rawQuote.is_manual === "boolean" ? rawQuote.is_manual : false,
		position:
			typeof rawQuote.position === "number" && Number.isFinite(rawQuote.position)
				? Math.trunc(rawQuote.position)
				: null,
		is_rich_message: isRich,
		is_external: isExternal,
		external_origin: externalOrigin,
		external_message_id: externalMessageId,
	};
}

export function extractQuoteFromMessageNative(message: unknown): ParsedTelegramQuote | null {
	if (!message || typeof message !== "object") return null;
	const ffi = loadUnifiedFfi();
	if (ffi && typeof ffi.symbols.fast_extract_quote_from_message === "function") {
		try {
			const { ptrVal, len, buf } = encodeArgSafe(JSON.stringify(message));
			sharedOutLenBuf[0] = 0n;
			const resPtr = ffi.symbols.fast_extract_quote_from_message(ptrVal, len, sharedOutLenPtr);
			keepAlive(buf, sharedOutLenBuf);
			const parsed = readScratchJson<ParsedTelegramQuote | null>(resPtr, null);
			if (parsed !== null) return parsed;
		} catch {}
	}
	return extractQuoteFromMessageFallback(message);
}
