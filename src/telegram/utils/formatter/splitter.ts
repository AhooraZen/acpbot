import {
	fastRepairHtml,
	fastRepairMarkdown,
	isNativeFormatterAvailable,
	splitMessageNative,
	splitTelegramHtmlNative,
} from "../../../utils/native-core";

const TELEGRAM_MAX_LENGTH = 4000;

export function adjustSurrogateBoundary(text: string, index: number): number {
	if (index <= 0 || index >= text.length) return index;
	const prev = text.charCodeAt(index - 1);
	const curr = text.charCodeAt(index);
	if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
		return index - 1;
	}
	return index;
}

function splitMessageFallback(text: string): string[] {
	const chunks: string[] = [];
	let remaining = text;
	const half = Math.floor(TELEGRAM_MAX_LENGTH / 2);

	while (remaining.length > 0) {
		if (remaining.length <= TELEGRAM_MAX_LENGTH) {
			chunks.push(remaining);
			break;
		}
		const maxIdx = adjustSurrogateBoundary(remaining, TELEGRAM_MAX_LENGTH);
		let cutIndex = remaining.lastIndexOf("\n", maxIdx);
		if (cutIndex < half) {
			cutIndex = remaining.lastIndexOf(" ", maxIdx);
		}
		if (cutIndex < half) {
			cutIndex = maxIdx;
		}
		const safeCut = Math.max(1, cutIndex);
		const adjusted = safeCut < remaining.length ? adjustSurrogateBoundary(remaining, safeCut) : safeCut;
		const finalCut = adjusted === 0 ? Math.min(2, remaining.length) : adjusted;
		chunks.push(remaining.slice(0, finalCut));
		remaining = remaining.slice(finalCut).trimStart();
	}
	return chunks;
}

export function splitMessage(text: string): string[] {
	if (text.length <= TELEGRAM_MAX_LENGTH) return [text];
	if (isNativeFormatterAvailable()) {
		return splitMessageNative(text);
	}
	return splitMessageFallback(text);
}

export function repairTelegramHtml(html: string): string {
	if (!html) return html;
	return fastRepairHtml(html);
}

export function splitTelegramHtml(html: string, maxLen = 4000): string[] {
	if (!html) return [];
	if (html.length <= maxLen) return [repairTelegramHtml(html)];
	return splitTelegramHtmlNative(html, maxLen);
}

export function repairUnclosedMarkdown(text: string): string {
	if (!text) return text;
	return fastRepairMarkdown(text);
}
