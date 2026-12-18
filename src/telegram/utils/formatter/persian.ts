import { enforceRtlPersianLinesNative } from "../../../utils/native-core";

const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";

export function enforceRtlPersianLines(text: string, isFa: boolean = true): string {
	if (!isFa || !text) return text;
	return enforceRtlPersianLinesNative(text, isFa);
}

export function toPersianDigits(n: number | string): string {
	return String(n).replace(/[0-9]/g, (d) => PERSIAN_DIGITS[d.charCodeAt(0) - 48] ?? d);
}

export function toEnglishDigits(str: string | number): string {
	return String(str).replace(/[\u06F0-\u06F9\u0660-\u0669]/g, (ch) => {
		const code = ch.charCodeAt(0);
		return String.fromCharCode(48 + (code >= 0x06f0 ? code - 0x06f0 : code - 0x0660));
	});
}

export function renderProgressBar(
	ratio: number,
	length = 8,
	filledChar = "█",
	emptyChar = "░",
): string {
	if (Number.isNaN(ratio) || Number.isNaN(length)) return "";
	const clamped = Math.min(1, Math.max(0, ratio));
	const prod = clamped * length;
	if (!(prod >= 0)) return "";
	const filledF = Math.round(prod);
	if (!Number.isFinite(filledF) || filledF < 0) return "";
	const emptyF = Math.max(0, length - filledF);
	const filled = Math.min(10_000, Math.trunc(filledF));
	const empty = Math.min(10_000, Math.trunc(emptyF));
	return filledChar.repeat(filled) + emptyChar.repeat(empty);
}
