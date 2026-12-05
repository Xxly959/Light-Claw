import { type Static, type TSchema, Type } from "typebox";
import { Compile, type Validator } from "typebox/compile";
import { HttpApiError } from "./protocol.js";

export const CreateSessionBodySchema = Type.Object(
	{
		title: Type.Optional(Type.String({ minLength: 1, maxLength: 255, description: "Optional session title" })),
		model_provider: Type.Optional(
			Type.String({ minLength: 1, maxLength: 64, description: "Optional model provider override" }),
		),
		model_id: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "Optional model ID override" })),
	},
	{ additionalProperties: false },
);

export type CreateSessionBody = Static<typeof CreateSessionBodySchema>;

export const SendMessageBodySchema = Type.Object(
	{
		content: Type.String({
			minLength: 1,
			maxLength: 32_000,
			description: "User message content to send to the agent",
		}),
		stream: Type.Optional(Type.Boolean({ description: "Whether to stream deltas using text/event-stream (SSE)" })),
	},
	{ additionalProperties: false },
);

export type SendMessageBody = Static<typeof SendMessageBodySchema>;

export const CreateRunBodySchema = Type.Object(
	{
		content: Type.String({
			minLength: 1,
			maxLength: 32_000,
			description: "User message content to execute asynchronously in the background",
		}),
	},
	{ additionalProperties: false },
);

export type CreateRunBody = Static<typeof CreateRunBodySchema>;

export const RunDtoSchema = Type.Object(
	{
		id: Type.String({ description: "Run UUID" }),
		run_id: Type.String({ description: "Run UUID alias matching id" }),
		session_id: Type.String({ description: "Session UUID" }),
		user_id: Type.String({ description: "Authenticated owner user ID" }),
		request_id: Type.String({ description: "Originating request ID" }),
		status: Type.Union([
			Type.Literal("queued"),
			Type.Literal("running"),
			Type.Literal("completed"),
			Type.Literal("failed"),
			Type.Literal("aborted"),
			Type.Literal("interrupted"),
		]),
		owner_instance_id: Type.String({ description: "Instance ID holding the run execution lease" }),
		heartbeat_at: Type.String({ format: "date-time" }),
		lease_expires_at: Type.String({ format: "date-time" }),
		user_message_seq: Type.Optional(Type.Integer({ minimum: 1 })),
		assistant_message_seq: Type.Optional(Type.Integer({ minimum: 1 })),
		last_event_id: Type.Integer({ minimum: 0 }),
		stop_reason: Type.Optional(Type.String()),
		error_code: Type.Optional(Type.String()),
		error_message: Type.Optional(Type.String()),
		created_at: Type.String({ format: "date-time" }),
		started_at: Type.Optional(Type.String({ format: "date-time" })),
		completed_at: Type.Optional(Type.String({ format: "date-time" })),
		updated_at: Type.String({ format: "date-time" }),
	},
	{ additionalProperties: false },
);

export const SessionDtoSchema = Type.Object(
	{
		id: Type.String({ description: "Session UUID" }),
		user_id: Type.String({ description: "Authenticated owner user ID" }),
		title: Type.String({ description: "Session title" }),
		model_provider: Type.String({ description: "Configured model provider" }),
		model_id: Type.String({ description: "Configured model ID" }),
		message_count: Type.Integer({ minimum: 0 }),
		total_input_tokens: Type.Integer({ minimum: 0 }),
		total_output_tokens: Type.Integer({ minimum: 0 }),
		total_cost_usd: Type.Number({ minimum: 0 }),
		created_at: Type.String({ format: "date-time" }),
		updated_at: Type.String({ format: "date-time" }),
	},
	{ additionalProperties: false },
);

export const MessageDtoSchema = Type.Object(
	{
		id: Type.Integer({ minimum: 0 }),
		session_id: Type.String(),
		user_id: Type.String(),
		seq: Type.Integer({ minimum: 1 }),
		role: Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("system"), Type.Literal("tool")]),
		content: Type.String(),
		request_id: Type.Optional(Type.String()),
		model_id: Type.Optional(Type.String()),
		input_tokens: Type.Integer({ minimum: 0 }),
		output_tokens: Type.Integer({ minimum: 0 }),
		cost_usd: Type.Number({ minimum: 0 }),
		stop_reason: Type.Optional(Type.String()),
		created_at: Type.String({ format: "date-time" }),
	},
	{ additionalProperties: false },
);

export const SessionListDataSchema = Type.Object(
	{
		items: Type.Array(SessionDtoSchema),
		next_cursor: Type.Optional(Type.String()),
		has_more: Type.Boolean(),
	},
	{ additionalProperties: false },
);

export const MessageListDataSchema = Type.Object(
	{
		session: SessionDtoSchema,
		items: Type.Array(MessageDtoSchema),
		next_cursor: Type.Optional(Type.String()),
		has_more: Type.Boolean(),
	},
	{ additionalProperties: false },
);

export const SendMessageDataSchema = Type.Object(
	{
		session_id: Type.String(),
		run_id: Type.Optional(Type.String()),
		user_message: MessageDtoSchema,
		assistant_message: MessageDtoSchema,
	},
	{ additionalProperties: false },
);

export const DeleteSessionDataSchema = Type.Object(
	{
		deleted: Type.Boolean(),
		session_id: Type.String(),
	},
	{ additionalProperties: false },
);

export const ErrorEnvelopeSchema = Type.Object(
	{
		code: Type.String(),
		message: Type.String(),
		request_id: Type.String(),
		details: Type.Optional(Type.Unknown()),
	},
	{ additionalProperties: false },
);

export function createSuccessEnvelopeSchema<T extends TSchema>(dataSchema: T): TSchema {
	return Type.Object(
		{
			code: Type.Literal("OK"),
			message: Type.String(),
			request_id: Type.String(),
			data: dataSchema,
		},
		{ additionalProperties: false },
	);
}

const validatorCache = new WeakMap<TSchema, Validator>();

function getCompiledValidator(schema: TSchema): Validator {
	let cached = validatorCache.get(schema);
	if (!cached) {
		cached = Compile(schema);
		validatorCache.set(schema, cached);
	}
	return cached;
}

export interface ValidationIssue {
	path: string;
	keyword: string;
	message: string;
}

export function validateSchema<T extends TSchema>(schema: T, value: unknown): Static<T> {
	const validator = getCompiledValidator(schema);
	if (validator.Check(value)) {
		return value as Static<T>;
	}
	const issues: ValidationIssue[] = validator.Errors(value).map((err) => ({
		path: err.instancePath || "/",
		keyword: err.keyword,
		message: err.message,
	}));
	throw new HttpApiError(400, "INVALID_ARGUMENT", "请求参数校验失败", { issues });
}

const SESSION_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export function validateSessionIdParam(raw: string): string {
	const trimmed = raw.trim();
	if (!SESSION_ID_REGEX.test(trimmed)) {
		throw new HttpApiError(400, "INVALID_ARGUMENT", "session_id 格式非法");
	}
	return trimmed;
}

export function validateRunIdParam(raw: string): string {
	const trimmed = raw.trim();
	if (!SESSION_ID_REGEX.test(trimmed)) {
		throw new HttpApiError(400, "INVALID_ARGUMENT", "run_id 格式非法");
	}
	return trimmed;
}

export function parseCursorLimitParam(raw: string | null, fallback: number, max: number): number {
	if (raw === null || !raw.trim()) return fallback;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
		throw new HttpApiError(400, "INVALID_ARGUMENT", `limit 必须是 1 到 ${max} 之间的整数`);
	}
	return parsed;
}
