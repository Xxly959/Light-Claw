import { join } from "node:path";
import { MysqlSessionRepository, type MysqlStoreConfig } from "./mysql-store.js";
import type { SessionRepository } from "./session-repository.js";
import { SqliteControlStore, SqliteSessionRepository } from "./sqlite-store.js";

export type SessionDbDriver = "sqlite" | "mysql";

export interface SessionRepositoryFactoryOptions {
	driver: SessionDbDriver;
	controlDir: string;
	sqliteStore?: SqliteControlStore;
	mysql?: MysqlStoreConfig;
}

export function createSessionRepository(options: SessionRepositoryFactoryOptions): SessionRepository {
	if (options.driver === "mysql") {
		return new MysqlSessionRepository({ config: options.mysql });
	}
	if (options.sqliteStore) {
		return new SqliteSessionRepository(options.sqliteStore, false);
	}
	const owned = new SqliteControlStore(join(options.controlDir, "lightclaw-state.sqlite"));
	return new SqliteSessionRepository(owned, true);
}
