import {
	fastRepairHtml,
	fastRepairMarkdown,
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

export function splitMessage(text: string): string[] {
	if (text.length <= TELEGRAM_MAX_LENGTH) return [text];
	return splitMessageNative(text);
}

export function repairTelegramHtml(html: string): string {
	if (!html) return html;
	return fastRepairHtml(html);
}

export function splitTelegramHtml(html: string, maxLen = 4000): string[] {
	if (!html) return [];
	return splitTelegramHtmlNative(html, maxLen);
}

export function repairUnclosedMarkdown(text: string): string {
	if (!text) return text;
	return fastRepairMarkdown(text);
}
