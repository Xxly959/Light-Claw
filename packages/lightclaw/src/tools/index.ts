import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { GoalStore } from "../goals/store.js";
import type { GoalVerificationRuntime } from "../goals/types.js";
import { createMemoryLintTool, type MemoryScopeConfig } from "../memory/layout-lint.js";
import { createMemorySearchTool, type MemoryRetrievalTracker } from "../memory/search.js";
import { createMemoryUpsertTool } from "../memory/upsert.js";
import type { Executor, ToolArchiveConfig } from "../sandbox.js";
import type { SqliteControlStore } from "../storage/sqlite-store.js";
import { createAttachTool, type UploadFunction } from "./attach.js";
import { createBashTool } from "./bash.js";
import { createEditTool } from "./edit.js";
import { createGoalTools } from "./goal.js";
import { createReadTool } from "./read.js";
import { createWriteTool } from "./write.js";

export interface MemoryToolsConfig {
	scope: MemoryScopeConfig;
	tracker?: MemoryRetrievalTracker;
	sqliteStore?: SqliteControlStore;
}

export function createLightClawTools(
	executor: Executor,
	goalStore: GoalStore,
	upload: UploadFunction,
	runtime: () => GoalVerificationRuntime,
	archiveConfig?: ToolArchiveConfig,
	memoryConfig?: MemoryToolsConfig,
): AgentTool[] {
	const readTool = createReadTool(executor);
	const trackedReadTool: AgentTool<typeof readTool.parameters> = memoryConfig?.tracker
		? {
				...readTool,
				execute: async (id, args, signal, onUpdate) => {
					const result = await readTool.execute(id, args, signal, onUpdate);
					memoryConfig.tracker?.recordReadPath(args.path);
					return result;
				},
			}
		: readTool;

	const tools: AgentTool[] = [
		trackedReadTool,
		createBashTool(executor, archiveConfig),
		createEditTool(executor),
		createWriteTool(executor),
		createAttachTool(upload),
		...createGoalTools(goalStore, runtime),
	];
	if (memoryConfig) {
		tools.push(createMemorySearchTool(memoryConfig.scope, memoryConfig.tracker, memoryConfig.sqliteStore));
		tools.push(createMemoryLintTool(memoryConfig.scope));
		tools.push(createMemoryUpsertTool(memoryConfig.scope));
	}
	return tools;
}
