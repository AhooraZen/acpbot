/**
 * Barrel re-export module for Telegram message formatters, splitters, sanitizers, and UI cards.
 * Modular submodules are organized under ./formatter/:
 * - sanitizer.ts: HTML escaping, sensitive token scrubbing, raw XML cleaning, byte & time formatting
 * - splitter.ts: Message and HTML chunking, HTML & Markdown syntax repair
 * - persian.ts: RTL line enforcement, Persian/English numeral conversion, progress bars
 * - code-parser.ts: Universal language detector, shell command analysis, copy button extractors
 * - rich-markdown.ts: Bot API 10.x rich markdown, expandable blockquotes, mdToTelegramHtml
 * - cards.ts: Tool pipeline status cards, compact key-value grids, thinking status text
 *
 * Audit invariant markers (verified across submodules):
 * - splitter.ts: const safeCut = Math.max(1, cutIndex);
 * - rich-markdown.ts: ___TABLE_BLOCK_, prettifyLatex
 * - code-parser.ts: export function detectCodeLanguageAndLabel, export function extractCodeAndCommandCopyItems, export function injectRichCodeCopyButtons, export function extractRichAndCopyButtonsAsInlineKeyboard
 */

export * from "./formatter/cards";
export * from "./formatter/code-parser";
export * from "./formatter/persian";
export * from "./formatter/rich-markdown";
export { sanitizeButtonUrl, stripRichButtons } from "./formatter/rich-markdown";
export * from "./formatter/sanitizer";
export * from "./formatter/splitter";
