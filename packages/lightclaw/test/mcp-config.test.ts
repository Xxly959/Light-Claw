import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfigForDiagnostics } from "../src/config.js";
import {
	loadMcpServerConfigs,
	normalizeMcpToolName,
	resolveTemplateString,
	validateTemplateString,
} from "../src/mcp/config.js";

const roots: string[] = [];

function envPlaceholder(name: string): string {
	return `$${`{${name}}`}`;
}

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-mcp-config-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("MCP 配置解析与 Fail-Closed 校验", () => {
	it("未配置时返回空对象", () => {
		expect(loadMcpServerConfigs({})).toEqual({});
	});

	it("支持内联 JSON 与 { mcpServers } 格式文件配置", () => {
		const inline = loadMcpServerConfigs({
			LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
				docs: {
					transport: "stdio",
					command: "node",
					args: ["server.mjs"],
					capabilities: ["mcp:read"],
					readOnlyTools: ["search_docs"],
					env: { API_TOKEN: envPlaceholder("DOCS_TOKEN") },
				},
			}),
		});
		expect(inline.docs).toMatchObject({
			id: "docs",
			enabled: true,
			transport: "stdio",
			command: "node",
			args: ["server.mjs"],
			capabilities: ["mcp:read"],
			readOnlyTools: ["search_docs"],
			timeoutMs: 30_000,
			maxTools: 64,
			env: { API_TOKEN: envPlaceholder("DOCS_TOKEN") },
		});

		const root = tempRoot();
		const filePath = join(root, "mcp.json");
		writeFileSync(
			filePath,
			JSON.stringify({
				mcpServers: {
					remote: {
						transport: "http",
						url: "https://mcp.example.com/rpc",
						capabilities: ["mcp:read", "mcp:write"],
						allowedTools: ["get_issue", "create_issue"],
						readOnlyTools: ["get_issue"],
						headers: { Authorization: `Bearer ${envPlaceholder("REMOTE_TOKEN")}` },
						channels: ["C-main"],
						timeoutMs: 15_000,
						maxTools: 20,
					},
				},
			}),
		);
		const fromFile = loadMcpServerConfigs({ LIGHTCLAW_MCP_CONFIG_FILE: filePath });
		expect(fromFile.remote).toMatchObject({
			id: "remote",
			transport: "http",
			url: "https://mcp.example.com/rpc",
			capabilities: ["mcp:read", "mcp:write"],
			allowedTools: ["get_issue", "create_issue"],
			readOnlyTools: ["get_issue"],
			channels: ["C-main"],
			timeoutMs: 15_000,
			maxTools: 20,
		});
	});

	it("拒绝同时配置内联 JSON 与配置文件", () => {
		const root = tempRoot();
		const filePath = join(root, "mcp.json");
		writeFileSync(filePath, "{}");
		expect(() =>
			loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: "{}",
				LIGHTCLAW_MCP_CONFIG_FILE: filePath,
			}),
		).toThrow("不能同时配置");
	});

	it("拒绝符号链接配置文件（O_NOFOLLOW）", () => {
		const root = tempRoot();
		const target = join(root, "target.json");
		const link = join(root, "link.json");
		writeFileSync(target, "{}");
		symlinkSync(target, link);
		expect(() => loadMcpServerConfigs({ LIGHTCLAW_MCP_CONFIG_FILE: link })).toThrow("LIGHTCLAW_MCP_CONFIG_FILE");
	});

	it("Fail-closed 拒绝缺失、空数组或未知 capabilities", () => {
		expect(() =>
			loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
					s1: { transport: "stdio", command: "node" },
				}),
			}),
		).toThrow("capabilities");

		expect(() =>
			loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
					s1: { transport: "stdio", command: "node", capabilities: [] },
				}),
			}),
		).toThrow("capabilities");

		expect(() =>
			loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
					s1: { transport: "stdio", command: "node", capabilities: ["exec"] },
				}),
			}),
		).toThrow("未知能力");
	});

	it("拒绝 readOnlyTools 未声明 mcp:read 或超出 allowedTools 范围", () => {
		expect(() =>
			loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
					s1: {
						transport: "stdio",
						command: "node",
						capabilities: ["mcp:write"],
						readOnlyTools: ["read_item"],
					},
				}),
			}),
		).toThrow("mcp:read");

		expect(() =>
			loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
					s1: {
						transport: "stdio",
						command: "node",
						capabilities: ["mcp:read"],
						allowedTools: ["list_items"],
						readOnlyTools: ["read_item"],
					},
				}),
			}),
		).toThrow("allowedTools");
	});

	it("拒绝非法 serverId、非 http/https URL、URL 内嵌凭据、header CRLF 与非法占位符", () => {
		expect(() =>
			loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
					bad__id: { transport: "stdio", command: "node", capabilities: ["mcp:read"] },
				}),
			}),
		).toThrow("server ID");

		expect(() =>
			loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
					s1: { transport: "http", url: "file:///etc/passwd", capabilities: ["mcp:read"] },
				}),
			}),
		).toThrow("http");

		expect(() =>
			loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
					s1: { transport: "http", url: "https://user:pass@mcp.example.com", capabilities: ["mcp:read"] },
				}),
			}),
		).toThrow("用户名或密码");

		expect(() =>
			loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
					s1: {
						transport: "http",
						url: "https://mcp.example.com",
						capabilities: ["mcp:read"],
						headers: { Authorization: "Bearer abc\r\nX-Injected: 1" },
					},
				}),
			}),
		).toThrow("换行符");

		expect(() => validateTemplateString(envPlaceholder("lowercase"), "test")).toThrow("占位符非法");
		expect(() => validateTemplateString(`$${"{UNCLOSED"}`, "test")).toThrow("未闭合");
	});

	it("loadConfigForDiagnostics 在未设置引用密钥时仍能通过并保留占位符", () => {
		const tokenPlaceholder = `Bearer ${envPlaceholder("SECRET_MCP_TOKEN")}`;
		const config = loadConfigForDiagnostics({
			LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
				remote: {
					transport: "http",
					url: "https://mcp.example.com/mcp",
					capabilities: ["mcp:read"],
					headers: { Authorization: tokenPlaceholder },
				},
			}),
		});
		expect(config.mcpServers?.remote).toMatchObject({
			transport: "http",
			headers: { Authorization: tokenPlaceholder },
		});
		expect(() => resolveTemplateString(tokenPlaceholder, {}, "headers.Authorization")).toThrow("SECRET_MCP_TOKEN");
		expect(resolveTemplateString(tokenPlaceholder, { SECRET_MCP_TOKEN: "tok-123" }, "headers.Authorization")).toBe(
			"Bearer tok-123",
		);
	});

	it("normalizeMcpToolName 保证长度 <= 64 且对超长名称附加确定性哈希", () => {
		expect(normalizeMcpToolName("docs", "search")).toBe("mcp__docs__search");
		const longA = normalizeMcpToolName("server", `${"x".repeat(80)}_alpha`);
		const longB = normalizeMcpToolName("server", `${"x".repeat(80)}_beta`);
		expect(longA.length).toBeLessThanOrEqual(64);
		expect(longB.length).toBeLessThanOrEqual(64);
		expect(longA).not.toBe(longB);
		expect(longA).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
	});
});
