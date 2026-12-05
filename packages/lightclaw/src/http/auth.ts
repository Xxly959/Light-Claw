import { createHash, timingSafeEqual } from "node:crypto";

export interface AuthenticatedHttpActor {
	userId: string;
	keyFingerprint: string;
}

const VALID_USER_ID = /^[A-Za-z0-9._@-]{1,128}$/;

function assertValidUserId(userId: string, source: string): string {
	const trimmed = userId.trim();
	if (!VALID_USER_ID.test(trimmed)) {
		throw new Error(`${source} 包含非法 user_id：${userId}`);
	}
	return trimmed;
}

function assertValidKey(apiKey: string, source: string): string {
	const trimmed = apiKey.trim();
	if (trimmed.length < 8 || trimmed.length > 512 || /\s/.test(trimmed)) {
		throw new Error(`${source} 包含非法 API Key（长度需 8..512 且不能含空白）`);
	}
	return trimmed;
}

/**
 * 解析 HTTP API Key -> user_id 映射。
 * - `LIGHTCLAW_HTTP_API_KEYS`: 逗号分隔的 `apiKey:userId` 列表
 * - `LIGHTCLAW_HTTP_API_KEYS_JSON`: JSON 对象 `{ "<apiKey>": "<userId>" }`
 */
export function parseHttpApiKeys(options: { keysCsv?: string; keysJson?: string }): Record<string, string> {
	const result: Record<string, string> = {};
	const csv = options.keysCsv?.trim();
	if (csv) {
		for (const item of csv
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean)) {
			const sep = item.indexOf(":");
			if (sep <= 0 || sep === item.length - 1) {
				throw new Error(`LIGHTCLAW_HTTP_API_KEYS 条目格式必须是 key:user_id：${item.slice(0, 8)}...`);
			}
			const key = assertValidKey(item.slice(0, sep), "LIGHTCLAW_HTTP_API_KEYS");
			const userId = assertValidUserId(item.slice(sep + 1), "LIGHTCLAW_HTTP_API_KEYS");
			if (key in result && result[key] !== userId) {
				throw new Error("LIGHTCLAW_HTTP_API_KEYS 存在重复 API Key 映射冲突");
			}
			result[key] = userId;
		}
	}

	const rawJson = options.keysJson?.trim();
	if (rawJson) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawJson);
		} catch (error) {
			throw new Error(
				`LIGHTCLAW_HTTP_API_KEYS_JSON 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("LIGHTCLAW_HTTP_API_KEYS_JSON 必须是 JSON 对象");
		}
		for (const [rawKey, rawUser] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof rawUser !== "string") {
				throw new Error("LIGHTCLAW_HTTP_API_KEYS_JSON 的值必须是字符串 user_id");
			}
			const key = assertValidKey(rawKey, "LIGHTCLAW_HTTP_API_KEYS_JSON");
			const userId = assertValidUserId(rawUser, "LIGHTCLAW_HTTP_API_KEYS_JSON");
			if (key in result && result[key] !== userId) {
				throw new Error("HTTP API Key 映射存在重复冲突");
			}
			result[key] = userId;
		}
	}

	return result;
}

function fixedLengthDigest(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

export function extractPresentedApiKey(headers: Record<string, string | string[] | undefined>): string | undefined {
	const rawApiKey = headers["x-api-key"];
	const apiKeyHeader = Array.isArray(rawApiKey) ? rawApiKey[0] : rawApiKey;
	if (apiKeyHeader?.trim()) {
		return apiKeyHeader.trim();
	}
	const rawAuth = headers.authorization;
	const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
	if (!authHeader) return undefined;
	const match = authHeader.match(/^Bearer\s+(.+)$/i);
	if (!match) return undefined;
	const token = match[1].trim();
	return token || undefined;
}

export class HttpApiKeyAuthenticator {
	private readonly entries: Array<{ userId: string; keyDigest: Buffer; fingerprint: string }>;

	constructor(keyMap: Record<string, string>) {
		this.entries = Object.entries(keyMap).map(([apiKey, userId]) => {
			const digest = fixedLengthDigest(apiKey);
			return {
				userId,
				keyDigest: digest,
				fingerprint: digest.toString("hex").slice(0, 12),
			};
		});
	}

	get size(): number {
		return this.entries.length;
	}

	authenticate(headers: Record<string, string | string[] | undefined>): AuthenticatedHttpActor | undefined {
		if (this.entries.length === 0) return undefined;
		const presented = extractPresentedApiKey(headers);
		if (!presented) return undefined;

		const presentedDigest = fixedLengthDigest(presented);
		let matched: AuthenticatedHttpActor | undefined;
		// 遍历所有条目以避免长度或命中位置导致的时序侧信道。
		for (const entry of this.entries) {
			if (timingSafeEqual(presentedDigest, entry.keyDigest)) {
				matched = {
					userId: entry.userId,
					keyFingerprint: entry.fingerprint,
				};
			}
		}
		return matched;
	}
}
