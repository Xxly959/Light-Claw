/**
 * 工具调用裁决。
 *
 * 判定顺序固定：能力缺失直接拒绝 -> 危险规则/信任降级/策略强制 -> 查一次性票据 -> 放行。
 * 任何一步都不依赖模型输出，只依赖工具名、参数与部署方配置。
 */

import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isWithin } from "../goals/control.js";
import { type ApprovalTicket, signatureFor } from "./approvals.js";
import { type ChannelGrant, capabilitiesFor, missingCapabilities, type ToolCapability } from "./capabilities.js";
import { assessDanger } from "./danger.js";
import { requiresApprovalUnderTrust, type TrustLevel } from "./trust.js";

export type PolicyDecision = "allow" | "approve" | "deny";

export interface DecideInput {
	toolName: string;
	args: Record<string, unknown> | undefined;
	trust: TrustLevel;
	grant: ChannelGrant;
	channelId: string;
	/** 工具自声明能力；缺省时回落到注册表。 */
	capabilities?: readonly ToolCapability[];
	/** 工具自带的额外审批原因（如未列入只读白名单的外部 MCP 工具）。 */
	approvalReasons?: readonly string[];
	approvals?: { consume(signature: string): ApprovalTicket | undefined };
	/** HTTP 宿主模式下将文件类工具严格限制在当前会话/频道目录内。 */
	allowedPathRoot?: string;
	pathBaseCwd?: string;
}

const FILE_BOUNDED_TOOLS = new Set(["read", "write", "edit", "attach"]);

function resolvePhysicalWithMissingTail(absPath: string): string | undefined {
	let current = absPath;
	const trailing: string[] = [];
	while (true) {
		try {
			lstatSync(current);
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") return undefined;
			const parent = dirname(current);
			if (parent === current) return undefined;
			trailing.push(current.slice(parent.length === 1 ? 1 : parent.length + 1));
			current = parent;
		}
	}
	let realAncestor: string;
	try {
		realAncestor = realpathSync(current);
	} catch {
		return undefined;
	}
	return trailing.length === 0 ? realAncestor : resolve(realAncestor, ...trailing.reverse());
}

/** 校验目标路径（解析符号链接后）是否严格位于允许的根目录内；悬空符号链接与非法路径一律拒绝。 */
export function isPathWithinAllowedRoot(
	rawPath: string,
	allowedRoot: string,
	baseCwd: string = process.cwd(),
): boolean {
	if (!rawPath || rawPath.includes("\0")) return false;
	const realRoot = resolvePhysicalWithMissingTail(resolve(allowedRoot));
	if (!realRoot) return false;
	const candidate = resolve(baseCwd, rawPath);
	const resolvedTarget = resolvePhysicalWithMissingTail(candidate);
	if (!resolvedTarget) return false;
	return isWithin(realRoot, resolvedTarget);
}

export interface DecisionResult {
	decision: PolicyDecision;
	reason: string;
	summary: string;
	signature: string;
	argsDigest: string;
	capabilities: readonly ToolCapability[];
	dangerReasons: readonly string[];
}

/** 参数摘要：稳定序列化后取 sha256，保证同样的调用得到同样的签名。 */
export function stableStringify(value: unknown, depth = 0): string {
	if (depth > 12) return '"[depth-limit]"';
	if (value === null) return "null";
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value !== "object") return "null";
	if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item, depth + 1)).join(",")}]`;
	const record = value as Record<string, unknown>;
	const entries = Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key], depth + 1)}`);
	return `{${entries.join(",")}}`;
}

export function digestArguments(args: Record<string, unknown> | undefined): string {
	return createHash("sha256")
		.update(stableStringify(args ?? {}))
		.digest("hex");
}

/** 策略强制审批只覆盖可能改变外部状态的写操作与外部 MCP 能力，避免 goal 控制被反复打断。 */
function forceApproval(grant: ChannelGrant, capabilities: readonly ToolCapability[]): boolean {
	if (grant.approval !== "always") return false;
	return capabilities.some(
		(capability) =>
			capability === "fs:write" ||
			capability === "exec" ||
			capability === "upload" ||
			capability === "mcp:read" ||
			capability === "mcp:write",
	);
}

export function decideToolCall(input: DecideInput): DecisionResult {
	const capabilities = input.capabilities ?? capabilitiesFor(input.toolName);
	const argsDigest = digestArguments(input.args);
	const signature = signatureFor(input.channelId, input.toolName, argsDigest);
	const assessment = assessDanger(input.toolName, input.args);
	const base = {
		summary: assessment.summary,
		signature,
		argsDigest,
		capabilities,
		dangerReasons: assessment.reasons,
	};

	if (capabilities.length === 0) {
		return { ...base, decision: "deny", reason: `工具 ${input.toolName} 未登记能力，拒绝执行` };
	}

	const missing = missingCapabilities(input.grant, capabilities);
	if (missing.length > 0) {
		return {
			...base,
			decision: "deny",
			reason: `频道策略未授予能力：${missing.join(", ")}`,
		};
	}

	if (input.allowedPathRoot && FILE_BOUNDED_TOOLS.has(input.toolName)) {
		const rawPath =
			typeof input.args?.path === "string"
				? input.args.path
				: typeof input.args?.file_path === "string"
					? input.args.file_path
					: undefined;
		if (!rawPath || !isPathWithinAllowedRoot(rawPath, input.allowedPathRoot, input.pathBaseCwd)) {
			return {
				...base,
				decision: "deny",
				reason: "HTTP 宿主模式禁止访问当前会话目录之外的路径",
			};
		}
	}

	const reasons: string[] = [...assessment.reasons];
	for (const extraReason of input.approvalReasons ?? []) {
		if (extraReason && !reasons.includes(extraReason)) reasons.push(extraReason);
	}
	if (capabilities.includes("mcp:write") && !reasons.some((reason) => reason.includes("MCP"))) {
		reasons.push("外部 MCP 写/外联能力需要确认");
	}
	if (requiresApprovalUnderTrust(capabilities, input.trust)) reasons.push("来源不可信，执行或外发需要确认");
	if (forceApproval(input.grant, capabilities)) reasons.push("频道策略要求每次确认");

	if (reasons.length === 0) {
		return { ...base, decision: "allow", reason: "符合频道策略" };
	}

	const ticket = input.approvals?.consume(signature);
	if (ticket) {
		return {
			...base,
			decision: "allow",
			reason: `已获批准（票据 ${ticket.id}，批准人 ${ticket.decidedBy ?? "unknown"}）`,
		};
	}

	return { ...base, decision: "approve", reason: reasons.join("；") };
}
