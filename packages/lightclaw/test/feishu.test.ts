import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import * as Lark from "@larksuiteoapi/node-sdk";
import { fauxAssistantMessage, registerFauxProvider } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import {
	createFeishuHttpClient,
	FeishuBot,
	parseFeishuPost,
	resolveNonBotMentions,
	stripAtTags,
	textOfContent,
} from "../src/feishu.js";
import { detectImageMimeType } from "../src/run-presenter.js";
import { createLightClawRuntime } from "../src/runtime.js";
import { ChannelStore } from "../src/store.js";
import type { ChatHandler } from "../src/transport.js";

const cleanups: Array<() => Promise<void> | void> = [];
const roots: string[] = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-feishu-test-"));
	roots.push(root);
	return root;
}

afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("飞书消息解析", () => {
	it("binds HTTP deadlines per client without changing SDK global defaults", async () => {
		const defaultTimeout = Lark.defaultHttpInstance.defaults.timeout;
		const request = vi.spyOn(Lark.defaultHttpInstance, "request").mockResolvedValue({ code: 0 });
		const first = createFeishuHttpClient(50);
		const second = createFeishuHttpClient(100);
		expect(await first.request({ url: "/first", timeout: 999 })).toEqual({ code: 0 });
		await second.post("/second", { text: "test" }, { headers: { "x-test": "test" } });
		expect(request.mock.calls[0]?.[0]).toMatchObject({ url: "/first", timeout: 50 });
		expect(request.mock.calls[1]?.[0]).toMatchObject({
			url: "/second",
			method: "POST",
			data: { text: "test" },
			timeout: 100,
			headers: { "x-test": "test" },
		});
		expect(Lark.defaultHttpInstance.defaults.timeout).toBe(defaultTimeout);
	});
	it("解析文本和富文本消息", () => {
		expect(textOfContent("text", JSON.stringify({ text: "你好" }))).toBe("你好");
		expect(textOfContent("post", JSON.stringify({ zh_cn: { content: [[{ tag: "text", text: "执行任务" }]] } }))).toBe(
			"执行任务",
		);
	});

	it("移除机器人提及并容忍非法内容", () => {
		expect(stripAtTags('<at user_id="ou_bot">LightClaw</at> 检查代码')).toBe("检查代码");
		expect(textOfContent("text", "not-json")).toBe("");
		expect(textOfContent("image", "{}")).toBe("");
	});
});

it("normalizes only explicit SDK bot mention keys and preserves token prefixes", () => {
	expect(stripAtTags("@_user_1 只回复 AGENT-fixed。 @_user_10", ["@_user_1"])).toBe("只回复 AGENT-fixed。 @_user_10");
	expect(stripAtTags("@_user_1 is literal without mention metadata")).toBe(
		"@_user_1 is literal without mention metadata",
	);
	expect(stripAtTags("@_user_1 检查", [""])).toBe("@_user_1 检查");
});

describe("飞书群聊被动旁听与上下文同步", () => {
	it("resolveNonBotMentions 仅将非机器人占位符替换为 @用户名并跳过自身 @bot", () => {
		const out = resolveNonBotMentions(
			"@_user_1 明天跟 @_user_10 和 @_user_2 对齐发布时间",
			[
				{ key: "@_user_1", id: { open_id: "ou_bob" }, name: "Bob" },
				{ key: "@_user_10", id: { open_id: "ou_carol" }, name: "Carol" },
				{ key: "@_user_2", id: { open_id: "ou_bot" }, name: "LightClaw" },
			],
			"ou_bot",
		);
		expect(out).toBe("@Bob 明天跟 @Carol 和 @_user_2 对齐发布时间");
	});

	it("未 @机器人 的群聊 text/post 静默写入 log.jsonl 且去重，不触发响应也不报不支持类型错误", () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		mkdirSync(workDir, { recursive: true });
		const handleEvent = vi.fn(async () => {});
		const handler: ChatHandler = {
			isRunning: () => false,
			handleStop: async () => {},
			handleQueueFailure: async () => {},
			handleEvent,
		};
		const bot = new FeishuBot(handler, {
			appId: "cli_test",
			appSecret: "secret_test",
			workingDir: workDir,
			store: new ChannelStore({ workingDir: workDir }),
		});
		const postSpy = vi.spyOn(bot, "postMessage").mockResolvedValue("om_reply");
		const hooks = bot as unknown as {
			botOpenId: string | null;
			onMessage(data: unknown): void;
			queues: { close(): void };
		};
		cleanups.push(() => hooks.queues.close());
		hooks.botOpenId = "ou_bot";

		// 1. 群里 Alice @Bob（未 @bot）发送文本消息
		const aliceMsg = {
			sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
			message: {
				message_id: "om_group_1",
				chat_id: "oc_group_passive",
				chat_type: "group",
				message_type: "text",
				create_time: "1764912000000",
				content: JSON.stringify({ text: "@_user_1 明天上午十点封板" }),
				mentions: [{ key: "@_user_1", id: { open_id: "ou_bob" }, name: "Bob" }],
			},
		};
		hooks.onMessage(aliceMsg);
		// 重复推送同 message_id 应幂等去重
		hooks.onMessage(aliceMsg);

		// 2. Bob（之前已从 mentions 学到昵称）直接群里回复富文本 post（未 @任何人）
		hooks.onMessage({
			sender: { sender_id: { open_id: "ou_bob" }, sender_type: "user" },
			message: {
				message_id: "om_group_2",
				chat_id: "oc_group_passive",
				chat_type: "group",
				message_type: "post",
				create_time: "1764912005000",
				content: JSON.stringify({
					zh_cn: { content: [[{ tag: "text", text: "收到，十点我准时合并分支" }]] },
				}),
			},
		});

		// 3. 未 @bot 的纯图片或未知类型消息应静默忽略，绝不发提示卡片或报错
		hooks.onMessage({
			sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
			message: {
				message_id: "om_group_img",
				chat_id: "oc_group_passive",
				chat_type: "group",
				message_type: "image",
				content: JSON.stringify({ image_key: "img_ignored" }),
			},
		});

		expect(handleEvent).not.toHaveBeenCalled();
		expect(postSpy).not.toHaveBeenCalled();

		const logLines = readFileSync(join(workDir, "oc_group_passive", "log.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map(
				(line) => JSON.parse(line) as { ts: string; user: string; userName?: string; text: string; isBot: boolean },
			);
		expect(logLines).toHaveLength(2);
		expect(logLines[0]).toMatchObject({
			ts: "om_group_1",
			user: "ou_alice",
			userName: "ou_alice",
			text: "@Bob 明天上午十点封板",
			isBot: false,
		});
		expect(logLines[1]).toMatchObject({
			ts: "om_group_2",
			user: "ou_bob",
			userName: "Bob",
			text: "收到，十点我准时合并分支",
			isBot: false,
		});
	});

	it("先发生群友间对话后被 @bot，Agent 通过 syncLogToSessionManager 结合群聊上下文作出回答", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");
		mkdirSync(workDir, { recursive: true });

		const faux = registerFauxProvider({ api: "faux-feishu-passive", provider: "faux-feishu-passive" });
		cleanups.push(() => faux.unregister());

		const observedContexts: Array<Array<{ role: string; text: string }>> = [];
		faux.setResponses([
			(context) => {
				observedContexts.push(
					context.messages.map((m) => ({
						role: m.role,
						text:
							typeof m.content === "string"
								? m.content
								: Array.isArray(m.content)
									? m.content.map((part) => ("text" in part ? String(part.text ?? "") : "")).join("")
									: "",
					})),
				);
				return fauxAssistantMessage("已汇总：Alice 和 Bob 约定周三下午三点上线", { stopReason: "stop" });
			},
		]);

		let receiveHandler: ((data: unknown) => Promise<void>) | undefined;
		const origRegister = Lark.EventDispatcher.prototype.register;
		vi.spyOn(Lark.EventDispatcher.prototype, "register").mockImplementation(function (
			this: Lark.EventDispatcher,
			handles: Parameters<Lark.EventDispatcher["register"]>[0],
		) {
			const record = handles as Record<string, unknown>;
			if (typeof record["im.message.receive_v1"] === "function") {
				receiveHandler = record["im.message.receive_v1"] as (data: unknown) => Promise<void>;
			}
			return origRegister.call(this, handles);
		});

		const createdMessages: string[] = [];
		const patchedMessages: string[] = [];
		let botInstance!: FeishuBot;

		const runtime = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "feishu",
				LIGHTCLAW_CONTROL_DIR: controlDir,
				LIGHTCLAW_FEISHU_APP_ID: "cli_e2e_passive",
				LIGHTCLAW_FEISHU_APP_SECRET: "secret_e2e_passive",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_MODEL_PROVIDER: "faux-feishu-passive",
				LIGHTCLAW_MODEL_ID: faux.getModel().id,
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: (handler, inbox) => {
				botInstance = new FeishuBot(handler, {
					appId: "cli_e2e_passive",
					appSecret: "secret_e2e_passive",
					workingDir: workDir,
					inbox,
					store: new ChannelStore({ workingDir: workDir }),
				});
				const internal = botInstance as unknown as {
					client: {
						request: (opts: unknown) => Promise<unknown>;
						im: {
							v1: {
								chat: { list: () => Promise<unknown> };
								message: {
									create: (opts: { data: { content: string } }) => Promise<unknown>;
									patch: (opts: { data: { content: string } }) => Promise<unknown>;
								};
							};
						};
					};
					ws: { start: () => Promise<void>; close: () => void };
				};
				internal.client.request = async () => ({ bot: { open_id: "ou_bot" } });
				internal.client.im.v1.chat.list = async () => ({
					code: 0,
					data: { items: [{ chat_id: "oc_team_chat", name: "研发群" }] },
				});
				internal.client.im.v1.message.create = async (opts) => {
					createdMessages.push(opts.data.content);
					return { code: 0, data: { message_id: `om_bot_${createdMessages.length}` } };
				};
				internal.client.im.v1.message.patch = async (opts) => {
					patchedMessages.push(opts.data.content);
					return { code: 0 };
				};
				internal.ws.start = async () => {};
				internal.ws.close = () => {};
				return botInstance;
			},
		});
		cleanups.push(() => runtime.shutdown());

		await runtime.start();
		expect(receiveHandler).toBeDefined();

		// 1. Alice 先在群里问 Bob（未 @bot）
		await receiveHandler!({
			sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
			message: {
				message_id: "om_chat_1",
				chat_id: "oc_team_chat",
				chat_type: "group",
				message_type: "text",
				create_time: "1764912000000",
				content: JSON.stringify({ text: "@_user_1 周三下午三点上线可以吗？" }),
				mentions: [{ key: "@_user_1", id: { open_id: "ou_bob" }, name: "Bob" }],
			},
		});

		// 2. Bob 直接回答 Alice（仍未 @bot）
		await receiveHandler!({
			sender: { sender_id: { open_id: "ou_bob" }, sender_type: "user" },
			message: {
				message_id: "om_chat_2",
				chat_id: "oc_team_chat",
				chat_type: "group",
				message_type: "text",
				create_time: "1764912010000",
				content: JSON.stringify({ text: "周三下午三点没问题，我负责数据库变更。" }),
			},
		});

		await runtime.idle();
		// 前两条群聊未触发任何机器人回复
		expect(createdMessages).toHaveLength(0);

		// 3. Alice 现在 @机器人 让它总结刚刚的群聊约定
		await receiveHandler!({
			sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
			message: {
				message_id: "om_chat_3",
				chat_id: "oc_team_chat",
				chat_type: "group",
				message_type: "text",
				create_time: "1764912020000",
				content: JSON.stringify({ text: "@_user_1 总结一下我们刚定的上线安排" }),
				mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "LightClaw" }],
			},
		});

		await runtime.idle();

		expect(observedContexts).toHaveLength(1);
		const ctxMsgs = observedContexts[0];
		expect(ctxMsgs.some((m) => m.role === "user" && m.text.includes("@Bob 周三下午三点上线可以吗？"))).toBe(true);
		expect(
			ctxMsgs.some((m) => m.role === "user" && m.text.includes("[Bob]: 周三下午三点没问题，我负责数据库变更。")),
		).toBe(true);
		expect(ctxMsgs.at(-1)?.text).toContain("总结一下我们刚定的上线安排");
		expect(
			[...createdMessages, ...patchedMessages].some((payload) =>
				payload.includes("已汇总：Alice 和 Bob 约定周三下午三点上线"),
			),
		).toBe(true);
	});
});

describe("飞书 post 富文本与图片消息解析及端到端验证", () => {
	it("parseFeishuPost 支持扁平 post 图片与混合富文本、多语言包裹及资源数量上限", () => {
		// 1. 扁平纯图片 post（私聊发送图片时飞书的真实格式）
		const flatImageOnly = parseFeishuPost(
			JSON.stringify({
				title: "",
				content: [[{ tag: "img", image_key: "img_v3_001" }]],
			}),
		);
		expect(flatImageOnly).toEqual({
			text: "",
			resources: [{ kind: "image", key: "img_v3_001", name: "image-1.png" }],
		});

		// 2. 扁平混合富文本：标题、text、a、at、多张 img 与 media
		const flatMixed = parseFeishuPost(
			JSON.stringify({
				title: "部署说明",
				content: [
					[
						{ tag: "at", user_id: "ou_bot", user_name: "LightClaw" },
						{ tag: "at", user_id: "ou_bob", user_name: "Bob" },
						{ tag: "text", text: " 请查看 " },
						{ tag: "a", text: "日志文档", href: "https://example.com/logs" },
					],
					[
						{ tag: "img", image_key: "img_v3_a" },
						{ tag: "img", image_key: "img_v3_b" },
						{ tag: "media", file_key: "file_v3_c" },
					],
				],
			}),
			"ou_bot",
		);
		expect(flatMixed.text).toBe("部署说明\n@Bob 请查看 日志文档 (https://example.com/logs)");
		expect(flatMixed.resources).toEqual([
			{ kind: "image", key: "img_v3_a", name: "image-1.png" },
			{ kind: "image", key: "img_v3_b", name: "image-2.png" },
			{ kind: "file", key: "file_v3_c", name: "media-1.bin" },
		]);
		expect(
			textOfContent(
				"post",
				JSON.stringify({ title: "", content: [[{ tag: "text", text: "我觉得lightclaw有点笨" }]] }),
			),
		).toBe("我觉得lightclaw有点笨");

		// 3. en_us 多语言包裹及 10 个资源上限 + 非法/超长 key 过滤
		const manyImages = Array.from({ length: 12 }, (_, idx) => ({
			tag: "img",
			image_key: `img_cap_${idx + 1}`,
		}));
		const capped = parseFeishuPost(
			JSON.stringify({
				en_us: {
					title: "Batch",
					content: [[{ tag: "img", image_key: "" }, { tag: "img", image_key: "x".repeat(513) }, ...manyImages]],
				},
			}),
		);
		expect(capped.text).toBe("Batch");
		expect(capped.resources).toHaveLength(10);
		expect(capped.resources[0]).toEqual({ kind: "image", key: "img_cap_1", name: "image-1.png" });
		expect(capped.resources[9]).toEqual({ kind: "image", key: "img_cap_10", name: "image-10.png" });
	});

	it("detectImageMimeType 根据魔数识别 PNG/JPEG/GIF/WebP 并忽略未知字节", () => {
		expect(detectImageMimeType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
		expect(detectImageMimeType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))).toBe("image/jpeg");
		expect(detectImageMimeType(Buffer.from("GIF89a..."))).toBe("image/gif");
		expect(detectImageMimeType(Buffer.from("RIFF\x00\x00\x00\x00WEBP"))).toBe("image/webp");
		expect(detectImageMimeType(Buffer.from("plain text"))).toBeUndefined();
	});

	it("私聊发送扁平 post 纯图片消息时能下载图片并以正确 ImageContent mimeType 传给视觉模型", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");
		mkdirSync(workDir, { recursive: true });

		const faux = registerFauxProvider({
			api: "faux-feishu-post-img",
			provider: "faux-feishu-post-img",
			models: [{ id: "faux-vision-model", input: ["text", "image"] }],
		});
		cleanups.push(() => faux.unregister());

		const observedImages: Array<{ mimeType: string; data: string }> = [];
		faux.setResponses([
			(context) => {
				for (const msg of context.messages) {
					if (msg.role === "user" && Array.isArray(msg.content)) {
						for (const part of msg.content) {
							if (part.type === "image") {
								observedImages.push({ mimeType: part.mimeType, data: part.data });
							}
						}
					}
				}
				return fauxAssistantMessage("已识别到你发送的 JPEG 图片", { stopReason: "stop" });
			},
		]);

		let receiveHandler: ((data: unknown) => Promise<void>) | undefined;
		const origRegister = Lark.EventDispatcher.prototype.register;
		vi.spyOn(Lark.EventDispatcher.prototype, "register").mockImplementation(function (
			this: Lark.EventDispatcher,
			handles: Parameters<Lark.EventDispatcher["register"]>[0],
		) {
			const record = handles as Record<string, unknown>;
			if (typeof record["im.message.receive_v1"] === "function") {
				receiveHandler = record["im.message.receive_v1"] as (data: unknown) => Promise<void>;
			}
			return origRegister.call(this, handles);
		});

		const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
		const getResourceCalls: Array<{ path: { message_id: string; file_key: string }; params: { type: string } }> = [];
		const postedTexts: string[] = [];
		const createdCards: string[] = [];
		const patchedCards: string[] = [];

		const runtime = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "feishu",
				LIGHTCLAW_CONTROL_DIR: controlDir,
				LIGHTCLAW_FEISHU_APP_ID: "cli_e2e_post_img",
				LIGHTCLAW_FEISHU_APP_SECRET: "secret_e2e_post_img",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_MODEL_PROVIDER: "faux-feishu-post-img",
				LIGHTCLAW_MODEL_ID: faux.getModel().id,
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: (handler, inbox) => {
				const botInstance = new FeishuBot(handler, {
					appId: "cli_e2e_post_img",
					appSecret: "secret_e2e_post_img",
					workingDir: workDir,
					inbox,
					store: new ChannelStore({ workingDir: workDir }),
				});
				const internal = botInstance as unknown as {
					client: {
						request: (opts: unknown) => Promise<unknown>;
						im: {
							v1: {
								chat: { list: () => Promise<unknown> };
								messageResource: {
									get: (opts: {
										path: { message_id: string; file_key: string };
										params: { type: string };
									}) => Promise<{ getReadableStream: () => Readable }>;
								};
								message: {
									create: (opts: { data: { msg_type: string; content: string } }) => Promise<unknown>;
									patch: (opts: { data: { content: string } }) => Promise<unknown>;
								};
							};
						};
					};
					ws: { start: () => Promise<void>; close: () => void };
				};
				internal.client.request = async () => ({ bot: { open_id: "ou_bot" } });
				internal.client.im.v1.chat.list = async () => ({ code: 0, data: { items: [] } });
				internal.client.im.v1.messageResource.get = async (opts) => {
					getResourceCalls.push(opts);
					return { getReadableStream: () => Readable.from([jpegBytes]) };
				};
				internal.client.im.v1.message.create = async (opts) => {
					if (opts.data.msg_type === "text") postedTexts.push(opts.data.content);
					else createdCards.push(opts.data.content);
					return { code: 0, data: { message_id: `om_dm_${createdCards.length + postedTexts.length}` } };
				};
				internal.client.im.v1.message.patch = async (opts) => {
					patchedCards.push(opts.data.content);
					return { code: 0 };
				};
				internal.ws.start = async () => {};
				internal.ws.close = () => {};
				return botInstance;
			},
		});
		cleanups.push(() => runtime.shutdown());

		await runtime.start();
		expect(receiveHandler).toBeDefined();

		await receiveHandler!({
			sender: { sender_id: { open_id: "ou_dm_user" }, sender_type: "user" },
			message: {
				message_id: "om_dm_post_img_1",
				chat_id: "oc_dm_chat",
				chat_type: "p2p",
				message_type: "post",
				create_time: "1764912000000",
				content: JSON.stringify({
					title: "",
					content: [[{ tag: "img", image_key: "img_v3_dm_1" }]],
				}),
			},
		});

		await vi.waitFor(() => expect(observedImages).toHaveLength(1), { timeout: 5000 });
		await runtime.idle();

		expect(postedTexts.some((msg) => msg.includes("当前不支持或无法解析此消息类型：post"))).toBe(false);
		expect(getResourceCalls).toEqual([
			{ path: { message_id: "om_dm_post_img_1", file_key: "img_v3_dm_1" }, params: { type: "image" } },
		]);
		expect(observedImages).toHaveLength(1);
		expect(observedImages[0]).toEqual({
			mimeType: "image/jpeg",
			data: jpegBytes.toString("base64"),
		});
		expect([...createdCards, ...patchedCards].some((payload) => payload.includes("已识别到你发送的 JPEG 图片"))).toBe(
			true,
		);
	});

	it("多轮群聊中先 @bot 对话、再发送未 @bot 的扁平 post 评价、最后 @bot 追问时能衔接上下文", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");
		mkdirSync(workDir, { recursive: true });

		const faux = registerFauxProvider({ api: "faux-feishu-multiturn", provider: "faux-feishu-multiturn" });
		cleanups.push(() => faux.unregister());

		const observedContexts: Array<Array<{ role: string; text: string }>> = [];
		faux.setResponses([
			() => fauxAssistantMessage("你好，我在，有什么可以帮忙？", { stopReason: "stop" }),
			(context) => {
				observedContexts.push(
					context.messages.map((m) => ({
						role: m.role,
						text:
							typeof m.content === "string"
								? m.content
								: Array.isArray(m.content)
									? m.content.map((part) => ("text" in part ? String(part.text ?? "") : "")).join("")
									: "",
					})),
				);
				return fauxAssistantMessage("我看到你刚在群里说我有点笨，我会继续改进。", { stopReason: "stop" });
			},
		]);

		let receiveHandler: ((data: unknown) => Promise<void>) | undefined;
		const origRegister = Lark.EventDispatcher.prototype.register;
		vi.spyOn(Lark.EventDispatcher.prototype, "register").mockImplementation(function (
			this: Lark.EventDispatcher,
			handles: Parameters<Lark.EventDispatcher["register"]>[0],
		) {
			const record = handles as Record<string, unknown>;
			if (typeof record["im.message.receive_v1"] === "function") {
				receiveHandler = record["im.message.receive_v1"] as (data: unknown) => Promise<void>;
			}
			return origRegister.call(this, handles);
		});

		const createdMessages: string[] = [];
		const patchedMessages: string[] = [];

		const runtime = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "feishu",
				LIGHTCLAW_CONTROL_DIR: controlDir,
				LIGHTCLAW_FEISHU_APP_ID: "cli_e2e_multi",
				LIGHTCLAW_FEISHU_APP_SECRET: "secret_e2e_multi",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_MODEL_PROVIDER: "faux-feishu-multiturn",
				LIGHTCLAW_MODEL_ID: faux.getModel().id,
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: (handler, inbox) => {
				const botInstance = new FeishuBot(handler, {
					appId: "cli_e2e_multi",
					appSecret: "secret_e2e_multi",
					workingDir: workDir,
					inbox,
					store: new ChannelStore({ workingDir: workDir }),
				});
				const internal = botInstance as unknown as {
					client: {
						request: (opts: unknown) => Promise<unknown>;
						im: {
							v1: {
								chat: { list: () => Promise<unknown> };
								message: {
									create: (opts: { data: { content: string } }) => Promise<unknown>;
									patch: (opts: { data: { content: string } }) => Promise<unknown>;
								};
							};
						};
					};
					ws: { start: () => Promise<void>; close: () => void };
				};
				internal.client.request = async () => ({ bot: { open_id: "ou_bot" } });
				internal.client.im.v1.chat.list = async () => ({
					code: 0,
					data: { items: [{ chat_id: "oc_group_multi", name: "测试群" }] },
				});
				internal.client.im.v1.message.create = async (opts) => {
					createdMessages.push(opts.data.content);
					return { code: 0, data: { message_id: `om_bot_m_${createdMessages.length}` } };
				};
				internal.client.im.v1.message.patch = async (opts) => {
					patchedMessages.push(opts.data.content);
					return { code: 0 };
				};
				internal.ws.start = async () => {};
				internal.ws.close = () => {};
				return botInstance;
			},
		});
		cleanups.push(() => runtime.shutdown());

		await runtime.start();
		expect(receiveHandler).toBeDefined();

		// 1. 首轮先 @bot 打招呼，让上下文里已有 user + assistant 历史记录
		await receiveHandler!({
			sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
			message: {
				message_id: "om_multi_1",
				chat_id: "oc_group_multi",
				chat_type: "group",
				message_type: "text",
				create_time: "1764912000000",
				content: JSON.stringify({ text: "@_user_1 在吗" }),
				mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "LightClaw" }],
			},
		});
		await runtime.idle();

		// 2. Alice 未 @bot 发送扁平 post 消息，且 create_time 非法（验证时间容错 fallback 不抛 RangeError）
		await receiveHandler!({
			sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
			message: {
				message_id: "om_multi_2",
				chat_id: "oc_group_multi",
				chat_type: "group",
				message_type: "post",
				create_time: "not-a-timestamp",
				content: JSON.stringify({
					title: "",
					content: [[{ tag: "text", text: "我觉得lightclaw有点笨" }]],
				}),
			},
		});
		await runtime.idle();

		// 3. Alice @bot 追问（触发消息仍保持未替换的 @_user_N 契约）
		await receiveHandler!({
			sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
			message: {
				message_id: "om_multi_3",
				chat_id: "oc_group_multi",
				chat_type: "group",
				message_type: "text",
				create_time: String(Date.now() + 1000),
				content: JSON.stringify({ text: "@_user_1 @_user_2 你觉得呢" }),
				mentions: [
					{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "LightClaw" },
					{ key: "@_user_2", id: { open_id: "ou_bob" }, name: "Bob" },
				],
			},
		});
		await runtime.idle();

		expect(observedContexts).toHaveLength(1);
		const ctxMsgs = observedContexts[0];
		expect(ctxMsgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "user"]);
		expect(ctxMsgs[2].text).toBe("[ou_alice]: 我觉得lightclaw有点笨");
		expect(ctxMsgs[3].text).toContain("@_user_2 你觉得呢");
		expect(
			[...createdMessages, ...patchedMessages].some((payload) =>
				payload.includes("我看到你刚在群里说我有点笨，我会继续改进。"),
			),
		).toBe(true);
	});
});
