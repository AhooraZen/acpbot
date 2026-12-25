import { z } from "zod";

export interface AcpHttpMcpServer {
	readonly type: "http";
	readonly name: string;
	readonly url: string;
	readonly headers: readonly { readonly name: string; readonly value: string }[];
}

export type AcpContentBlock =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string }
	| { readonly type: "audio"; readonly data: string; readonly mimeType: string }
	| {
			readonly type: "resource";
			readonly resource: {
				readonly uri: string;
				readonly mimeType?: string;
				readonly text: string;
			};
	  };

export const AcpModelInfoSchema = z.object({
	modelId: z.string(),
	name: z.string(),
	description: z.string().optional(),
});
export type AcpModelInfo = z.infer<typeof AcpModelInfoSchema>;

export const AcpModeInfoSchema = z.object({
	id: z.string(),
	name: z.string(),
	description: z.string().optional(),
});
export type AcpModeInfo = z.infer<typeof AcpModeInfoSchema>;

export const AcpConfigOptionValueSchema = z.object({
	value: z.string(),
	name: z.string(),
	description: z.string().optional(),
});
export type AcpConfigOptionValue = z.infer<typeof AcpConfigOptionValueSchema>;

export const AcpConfigOptionSchema = z.object({
	id: z.string(),
	name: z.string(),
	category: z.string().optional(),
	type: z.string(),
	currentValue: z.string(),
	options: z.array(AcpConfigOptionValueSchema),
});
export type AcpConfigOption = z.infer<typeof AcpConfigOptionSchema>;

export const AcpAvailableCommandSchema = z.object({
	name: z.string(),
	description: z.string().optional().default(""),
});
export type AcpAvailableCommand = z.infer<typeof AcpAvailableCommandSchema>;

export const AcpSessionSummarySchema = z.object({
	sessionId: z.string(),
	cwd: z.string(),
	title: z.string().optional(),
	updatedAt: z.string().optional(),
});
export type AcpSessionSummary = z.infer<typeof AcpSessionSummarySchema>;

export const AcpInitializeResultSchema = z.object({
	protocolVersion: z.number(),
	agentInfo: z
		.object({
			name: z.string(),
			version: z.string().optional(),
		})
		.optional(),
	agentCapabilities: z.record(z.string(), z.unknown()).optional(),
});
export type AcpInitializeResult = z.infer<typeof AcpInitializeResultSchema>;

export const AcpSessionStateSchema = z.object({
	sessionId: z.string(),
	models: z
		.object({
			availableModels: z.array(AcpModelInfoSchema),
			currentModelId: z.string(),
		})
		.optional(),
	modes: z
		.object({
			currentModeId: z.string(),
			availableModes: z.array(AcpModeInfoSchema),
		})
		.optional(),
	configOptions: z.array(AcpConfigOptionSchema).optional(),
	_meta: z
		.object({
			antigravity: z
				.object({
					tier: z
						.object({
							id: z.string(),
							name: z.string(),
							upgradeUri: z.string().optional(),
						})
						.optional(),
				})
				.passthrough()
				.optional(),
		})
		.passthrough()
		.optional(),
});
export type AcpSessionState = z.infer<typeof AcpSessionStateSchema>;

export const AcpTextContentSchema = z
	.object({
		type: z.string(),
		text: z.string().optional(),
	})
	.passthrough();

export const AcpSessionUpdateSchema = z.discriminatedUnion("sessionUpdate", [
	z.object({
		sessionUpdate: z.literal("agent_message_chunk"),
		content: AcpTextContentSchema,
		messageId: z.string().optional(),
	}),
	z.object({
		sessionUpdate: z.literal("agent_thought_chunk"),
		content: AcpTextContentSchema,
	}),
	z.object({
		sessionUpdate: z.literal("user_message_chunk"),
		content: AcpTextContentSchema,
	}),
	z
		.object({
			sessionUpdate: z.literal("tool_call"),
			toolCallId: z.string(),
			name: z.string().optional(),
			title: z.string().optional(),
			kind: z.string().optional(),
			status: z.string().optional(),
			args: z.unknown().optional(),
			rawInput: z.unknown().optional(),
		})
		.passthrough(),
	z
		.object({
			sessionUpdate: z.literal("tool_call_update"),
			toolCallId: z.string(),
			name: z.string().optional(),
			title: z.string().optional(),
			kind: z.string().optional(),
			status: z.string().optional(),
			args: z.unknown().optional(),
			rawInput: z.unknown().optional(),
			rawOutput: z.unknown().optional(),
			content: z.unknown().optional(),
		})
		.passthrough(),
	z
		.object({
			sessionUpdate: z.literal("plan"),
			entries: z.array(z.record(z.string(), z.unknown())).optional(),
		})
		.passthrough(),
	z.object({
		sessionUpdate: z.literal("usage_update"),
		used: z.number(),
		size: z.number(),
	}),
	z.object({
		sessionUpdate: z.literal("session_info_update"),
		title: z.string().optional(),
	}),
	z.object({
		sessionUpdate: z.literal("available_commands_update"),
		availableCommands: z.array(AcpAvailableCommandSchema),
	}),
	z.object({
		sessionUpdate: z.literal("current_mode_update"),
		currentModeId: z.string(),
	}),
	z.object({
		sessionUpdate: z.literal("config_option_update"),
		configOptions: z.array(AcpConfigOptionSchema),
	}),
]);
export type AcpSessionUpdate = z.infer<typeof AcpSessionUpdateSchema>;

export const AcpSessionUpdateNotificationSchema = z.object({
	sessionId: z.string(),
	update: z.union([
		AcpSessionUpdateSchema,
		z.object({ sessionUpdate: z.string() }).passthrough(),
	]),
});

export const AcpPermissionOptionSchema = z.object({
	optionId: z.string(),
	name: z.string(),
	kind: z.string().optional(),
});
export type AcpPermissionOption = z.infer<typeof AcpPermissionOptionSchema>;

export const AcpPermissionRequestParamsSchema = z.object({
	sessionId: z.string(),
	toolCall: z
		.object({
			toolCallId: z.string().optional(),
			title: z.string().optional(),
			name: z.string().optional(),
			kind: z.string().optional(),
			rawInput: z.unknown().optional(),
			args: z.unknown().optional(),
		})
		.passthrough()
		.optional(),
	options: z.array(AcpPermissionOptionSchema),
});

export interface AcpPermissionRequest {
	readonly rpcId: number | string;
	readonly sessionId: string;
	readonly toolCall?: z.infer<typeof AcpPermissionRequestParamsSchema>["toolCall"];
	readonly options: readonly AcpPermissionOption[];
}

export const AcpPromptResultSchema = z.object({
	stopReason: z.string(),
	usage: z
		.object({
			inputTokens: z.number().optional(),
			outputTokens: z.number().optional(),
			cachedReadTokens: z.number().optional(),
			cachedWriteTokens: z.number().optional(),
			thoughtTokens: z.number().optional(),
			totalTokens: z.number().optional(),
		})
		.optional(),
});
export type AcpPromptResult = z.infer<typeof AcpPromptResultSchema>;

export const JsonRpcEnvelopeSchema = z.object({
	jsonrpc: z.literal("2.0").optional(),
	id: z.union([z.number(), z.string()]).optional(),
	method: z.string().optional(),
	params: z.unknown().optional(),
	result: z.unknown().optional(),
	error: z
		.object({
			code: z.number(),
			message: z.string(),
			data: z.unknown().optional(),
		})
		.optional(),
});
export type JsonRpcEnvelope = z.infer<typeof JsonRpcEnvelopeSchema>;
export type AcpTextContent = z.infer<typeof AcpTextContentSchema>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAcpTextContent(value: unknown): value is AcpTextContent {
	if (!isPlainRecord(value)) return false;
	if (typeof value.type !== "string") return false;
	if (value.text !== undefined && typeof value.text !== "string") return false;
	return true;
}

/**
 * Fast boundary validator for inbound JSON-RPC 2.0 envelopes.
 * Enforces the exact same contract as `JsonRpcEnvelopeSchema` without Zod object allocation overhead.
 */
export function parseJsonRpcEnvelopeFast(raw: unknown): JsonRpcEnvelope | null {
	if (!isPlainRecord(raw)) return null;

	const jsonrpc = raw.jsonrpc;
	if (jsonrpc !== undefined && jsonrpc !== "2.0") return null;

	const id = raw.id;
	if (id !== undefined && typeof id !== "number" && typeof id !== "string") return null;

	const method = raw.method;
	if (method !== undefined && typeof method !== "string") return null;

	const rawError = raw.error;
	let error: JsonRpcEnvelope["error"];
	if (rawError !== undefined) {
		if (!isPlainRecord(rawError)) return null;
		if (typeof rawError.code !== "number" || typeof rawError.message !== "string") return null;
		error =
			rawError.data !== undefined
				? { code: rawError.code, message: rawError.message, data: rawError.data }
				: { code: rawError.code, message: rawError.message };
	}

	return {
		jsonrpc,
		id,
		method,
		params: raw.params,
		result: raw.result,
		error,
	};
}

/**
 * Fast boundary parser for `session/update` notifications.
 * Uses strict manual guards for hot streaming chunk events (95%+ of traffic) and delegates
 * rarer structured updates to `AcpSessionUpdateSchema` once (eliminating double Zod parsing).
 */
export function parseSessionUpdateNotificationFast(
	params: unknown,
): { readonly sessionId: string; readonly update: AcpSessionUpdate } | null {
	if (!isPlainRecord(params)) return null;
	const sessionId = params.sessionId;
	if (typeof sessionId !== "string") return null;

	const rawUpdate = params.update;
	if (!isPlainRecord(rawUpdate)) return null;
	const kind = rawUpdate.sessionUpdate;
	if (typeof kind !== "string") return null;

	if (kind === "agent_message_chunk") {
		if (!isAcpTextContent(rawUpdate.content)) return null;
		const messageId = rawUpdate.messageId;
		if (messageId !== undefined && typeof messageId !== "string") return null;
		return {
			sessionId,
			update:
				messageId !== undefined
					? { sessionUpdate: "agent_message_chunk", content: rawUpdate.content, messageId }
					: { sessionUpdate: "agent_message_chunk", content: rawUpdate.content },
		};
	}

	if (kind === "agent_thought_chunk" || kind === "user_message_chunk") {
		if (!isAcpTextContent(rawUpdate.content)) return null;
		return {
			sessionId,
			update: { sessionUpdate: kind, content: rawUpdate.content },
		};
	}

	if (kind === "usage_update") {
		if (typeof rawUpdate.used !== "number" || typeof rawUpdate.size !== "number") return null;
		return {
			sessionId,
			update: { sessionUpdate: "usage_update", used: rawUpdate.used, size: rawUpdate.size },
		};
	}

	const parsed = AcpSessionUpdateSchema.safeParse(rawUpdate);
	if (!parsed.success) return null;
	return { sessionId, update: parsed.data };
}

export interface AcpSessionCache {
	sessionId: string;
	models?: { availableModels: readonly AcpModelInfo[]; currentModelId: string };
	modes?: { currentModeId: string; availableModes: readonly AcpModeInfo[] };
	configOptions: readonly AcpConfigOption[];
	availableCommands: readonly AcpAvailableCommand[];
	usage?: { used: number; size: number };
	title?: string;
	tierName?: string;
}
