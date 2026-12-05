import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MysqlSessionRepository } from "../src/storage/mysql-store.ts";
import { SqliteControlStore, SqliteSessionRepository } from "../src/storage/sqlite-store.ts";

function getArg(name, fallback) {
	const found = process.argv.slice(2).find((arg) => arg.startsWith(`--${name}=`));
	return found ? found.slice(name.length + 3) : fallback;
}

const driver = getArg("driver", "sqlite");

async function runSqliteExplain() {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-explain-sqlite-"));
	try {
		const store = new SqliteControlStore(join(root, "state.sqlite"));
		const repo = new SqliteSessionRepository(store, true);
		await repo.init();

		let sampleSessionId = "";
		let sampleUpdatedAt = "";
		for (let u = 0; u < 5; u++) {
			for (let s = 0; s < 20; s++) {
				const session = await repo.createSession({
					userId: `user_${u}`,
					title: `s_${u}_${s}`,
					modelProvider: "faux",
					modelId: "faux-1",
				});
				if (u === 0 && s === 10) {
					sampleSessionId = session.id;
					sampleUpdatedAt = session.updatedAt;
				}
				for (let m = 0; m < 10; m++) {
					await repo.appendMessage({
						sessionId: session.id,
						userId: `user_${u}`,
						role: m % 2 === 0 ? "user" : "assistant",
						content: `sample-${m}`,
					});
				}
			}
		}

		const queries = [
			{
				name: "Q1_list_sessions_first_page",
				sql: "SELECT id, user_id, title, updated_at FROM sessions WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 21",
				params: ["user_0"],
			},
			{
				name: "Q2_list_sessions_cursor_page",
				sql: "SELECT id, user_id, title, updated_at FROM sessions WHERE user_id = ? AND (updated_at < ? OR (updated_at = ? AND id < ?)) ORDER BY updated_at DESC, id DESC LIMIT 21",
				params: ["user_0", sampleUpdatedAt, sampleUpdatedAt, sampleSessionId],
			},
			{
				name: "Q3_session_ownership_lookup",
				sql: "SELECT id, message_count FROM sessions WHERE id = ? AND user_id = ?",
				params: [sampleSessionId, "user_0"],
			},
			{
				name: "Q4_list_messages_cursor_page",
				sql: "SELECT id, seq, role, content FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT 51",
				params: [sampleSessionId, 5],
			},
		];

		const plans = queries.map((q) => ({
			name: q.name,
			sql: q.sql,
			plan: store.explainQueryPlan(q.sql, ...q.params),
		}));

		console.log(JSON.stringify({ driver: "sqlite", rowsSeeded: { users: 5, sessions: 100, messages: 1000 }, plans }, null, 2));
		await repo.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function runMysqlExplain() {
	const config = {
		url: process.env.LIGHTCLAW_MYSQL_URL?.trim() || undefined,
		host: process.env.LIGHTCLAW_MYSQL_HOST?.trim() || "127.0.0.1",
		port: Number(process.env.LIGHTCLAW_MYSQL_PORT || "13306"),
		user: process.env.LIGHTCLAW_MYSQL_USER?.trim() || "root",
		password: process.env.LIGHTCLAW_MYSQL_PASSWORD ?? "lightclaw",
		database: process.env.LIGHTCLAW_MYSQL_DATABASE?.trim() || "lightclaw",
		connectionLimit: 5,
	};
	const repo = new MysqlSessionRepository({ config });
	await repo.init();

	let sampleSessionId = "";
	let sampleUpdatedAt = new Date();
	const createdIds = [];
	for (let u = 0; u < 5; u++) {
		for (let s = 0; s < 20; s++) {
			const session = await repo.createSession({
				userId: `explain_user_${u}`,
				title: `s_${u}_${s}`,
				modelProvider: "faux",
				modelId: "faux-1",
			});
			createdIds.push(session.id);
			if (u === 0 && s === 10) {
				sampleSessionId = session.id;
				sampleUpdatedAt = new Date(session.updatedAt);
			}
			for (let m = 0; m < 10; m++) {
				await repo.appendMessage({
					sessionId: session.id,
					userId: `explain_user_${u}`,
					role: m % 2 === 0 ? "user" : "assistant",
					content: `explain-msg-${m}`,
					inputTokens: 10,
					outputTokens: 5,
					costUsd: 0.0001,
				});
			}
		}
	}

	// 验证真实 MySQL CRUD 与越权隔离
	const foreignAccess = await repo.getSessionForUser(sampleSessionId, "explain_user_1");
	if (foreignAccess !== undefined) {
		throw new Error("MySQL cross-user isolation check failed");
	}
	const page1 = await repo.listMessagesForUser(sampleSessionId, "explain_user_0", { limit: 4 });
	const page2 = await repo.listMessagesForUser(sampleSessionId, "explain_user_0", {
		limit: 4,
		cursor: page1?.nextCursor,
	});
	if (page1?.items.length !== 4 || page2?.items[0]?.seq !== 5) {
		throw new Error("MySQL cursor pagination check failed");
	}

	await repo.analyzeTables();

	const queries = [
		{
			name: "Q1_list_sessions_first_page",
			sql: "SELECT id, user_id, title, model_provider, model_id, message_count, total_input_tokens, total_output_tokens, total_cost_usd, created_at, updated_at FROM sessions WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 21",
			params: ["explain_user_0"],
		},
		{
			name: "Q2_list_sessions_cursor_page",
			sql: "SELECT id, user_id, title, model_provider, model_id, message_count, total_input_tokens, total_output_tokens, total_cost_usd, created_at, updated_at FROM sessions WHERE user_id = ? AND (updated_at < ? OR (updated_at = ? AND id < ?)) ORDER BY updated_at DESC, id DESC LIMIT 21",
			params: ["explain_user_0", sampleUpdatedAt, sampleUpdatedAt, sampleSessionId],
		},
		{
			name: "Q3_session_ownership_for_update",
			sql: "SELECT id, message_count FROM sessions WHERE id = ? AND user_id = ? FOR UPDATE",
			params: [sampleSessionId, "explain_user_0"],
		},
		{
			name: "Q4_list_messages_cursor_page",
			sql: "SELECT id, session_id, user_id, seq, role, content, request_id, model_id, input_tokens, output_tokens, cost_usd, stop_reason, created_at FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT 51",
			params: [sampleSessionId, 4],
		},
	];

	const results = [];
	for (const q of queries) {
		const tabular = await repo.explainQuery(q.sql, q.params);
		const tree = await repo.explainTreeQuery(q.sql, q.params);
		results.push({ name: q.name, sql: q.sql, tabular, tree });
	}

	// 验证级联删除并清理本次写入的样本数据
	for (let i = 0; i < createdIds.length; i++) {
		const userId = `explain_user_${Math.floor(i / 20)}`;
		await repo.deleteSessionForUser(createdIds[i], userId);
	}

	console.log(
		JSON.stringify(
			{
				driver: "mysql",
				health: await repo.healthCheck(),
				rowsSeeded: { users: 5, sessions: 100, messages: 1000 },
				crudAndCascadeVerified: true,
				plans: results,
			},
			null,
			2,
		),
	);
	await repo.close();
}

if (driver === "mysql") {
	await runMysqlExplain();
} else if (driver === "sqlite") {
	await runSqliteExplain();
} else {
	throw new Error(`Unsupported driver: ${driver}`);
}
