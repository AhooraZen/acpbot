import type { Context } from "grammy";
import type { Message } from "grammy/types";

interface AlbumBucket {
	readonly ctx: Context;
	readonly messages: Message[];
	timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_FLUSH_MS = 350;
const MAX_ALBUM_ITEMS = 10;

/** Buffers Telegram media_group_id items briefly so an album triggers one ACP prompt. */
export class AlbumCollector {
	private readonly buckets = new Map<string, AlbumBucket>();
	private readonly flushMs: number;
	private readonly onFlush: (ctx: Context, messages: readonly Message[]) => void | Promise<void>;

	constructor(
		onFlush: (ctx: Context, messages: readonly Message[]) => void | Promise<void>,
		flushMs = DEFAULT_FLUSH_MS,
	) {
		this.onFlush = onFlush;
		this.flushMs = flushMs;
	}

	push(ctx: Context, chatKey: string): boolean {
		const msg = ctx.message;
		const groupId = msg?.media_group_id;
		if (!msg || !groupId) return false;

		const bucketKey = `${chatKey}:${groupId}`;
		const existing = this.buckets.get(bucketKey);
		if (existing) {
			if (existing.messages.some((m) => m.message_id === msg.message_id)) {
				return true;
			}
			clearTimeout(existing.timer);
			existing.messages.push(msg);
			if (existing.messages.length >= MAX_ALBUM_ITEMS) {
				this.flush(bucketKey);
				return true;
			}
			existing.timer = setTimeout(() => this.flush(bucketKey), this.flushMs);
			return true;
		}

		const timer = setTimeout(() => this.flush(bucketKey), this.flushMs);
		this.buckets.set(bucketKey, { ctx, messages: [msg], timer });
		return true;
	}

	private flush(bucketKey: string): void {
		const bucket = this.buckets.get(bucketKey);
		if (!bucket) return;
		this.buckets.delete(bucketKey);
		clearTimeout(bucket.timer);
		const ordered = [...bucket.messages].sort((a, b) => a.message_id - b.message_id);
		void Promise.resolve(this.onFlush(bucket.ctx, ordered)).catch((err) => {
			console.error("[album] flush handler error:", err);
		});
	}

	clear(): void {
		for (const bucket of this.buckets.values()) {
			clearTimeout(bucket.timer);
		}
		this.buckets.clear();
	}
}
