import { check, sleep } from "k6";
import http from "k6/http";
import { Counter } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://app:8080";
const API_KEY = __ENV.API_KEY || "lc_demo_alice_key";
const SCENARIO = __ENV.K6_SCENARIO || "messages";
const VUS = Number(__ENV.K6_VUS || (SCENARIO === "sse" ? 50 : SCENARIO === "ratelimit" ? 20 : 40));
const DURATION = __ENV.K6_DURATION || "15s";
const SESSION_COUNT = Math.max(VUS, Number(__ENV.K6_SESSION_COUNT || 60));

const status2xx = new Counter("lc_status_2xx");
const status429 = new Counter("lc_status_429");
const status5xx = new Counter("lc_status_5xx");
const statusOther = new Counter("lc_status_other");

export const options = {
	vus: VUS,
	duration: DURATION,
	summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
	setupTimeout: "120s",
};

const AUTH_HEADERS = {
	Authorization: `Bearer ${API_KEY}`,
	"Content-Type": "application/json",
};

export function setup() {
	if (SCENARIO === "ratelimit") {
		http.setResponseCallback(http.expectedStatuses(200, 201, 429));
	} else {
		http.setResponseCallback(http.expectedStatuses(200, 201));
	}

	const sessionIds = [];
	for (let i = 0; i < SESSION_COUNT; i += 1) {
		const res = http.post(
			`${BASE_URL}/api/v1/sessions`,
			JSON.stringify({ title: `k6-${SCENARIO}-${i}` }),
			{ headers: AUTH_HEADERS, responseType: "text" },
		);
		if (res.status !== 201) {
			throw new Error(`setup create session ${i} failed: status=${res.status} body=${res.body}`);
		}
		const parsed = JSON.parse(String(res.body));
		sessionIds.push(parsed.data.id);
	}
	if (SCENARIO === "ratelimit") {
		// 等待令牌桶重新充盈至满桶容量，避免 setup 期建会话损耗影响首秒突发观测。
		sleep(2);
	}
	return { sessionIds };
}

function recordStatus(statusCode) {
	if (statusCode >= 200 && statusCode < 300) status2xx.add(1);
	else if (statusCode === 429) status429.add(1);
	else if (statusCode >= 500) status5xx.add(1);
	else statusOther.add(1);
}

export default function (data) {
	if (SCENARIO === "ratelimit") {
		http.setResponseCallback(http.expectedStatuses(200, 201, 429));
	} else {
		http.setResponseCallback(http.expectedStatuses(200, 201));
	}

	const sessions = data.sessionIds;
	const sessionId = sessions[(__VU - 1) % sessions.length];

	if (SCENARIO === "sse") {
		const promptText =
			"Benchmark SSE concurrent stream payload segment alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu.";
		const res = http.post(
			`${BASE_URL}/api/v1/sessions/${sessionId}/messages`,
			JSON.stringify({ content: promptText, stream: true }),
			{ headers: AUTH_HEADERS, timeout: "30s", responseType: "text" },
		);
		recordStatus(res.status);
		const body = String(res.body || "");
		const ctype = String(res.headers["Content-Type"] || res.headers["content-type"] || "");
		check(res, {
			"sse status 200": (r) => r.status === 200,
			"sse content-type": () => ctype.includes("text/event-stream"),
			"sse frames complete": () =>
				body.includes("event: start") && body.includes("event: delta") && body.includes("event: done"),
		});
		return;
	}

	if (SCENARIO === "ratelimit") {
		const res = http.get(`${BASE_URL}/api/v1/sessions/${sessionId}/messages?limit=10`, {
			headers: { Authorization: `Bearer ${API_KEY}` },
			responseType: "text",
		});
		recordStatus(res.status);
		check(res, {
			"ratelimit status 200 or 429": (r) => r.status === 200 || r.status === 429,
			"no 5xx": (r) => r.status < 500,
		});
		return;
	}

	const postRes = http.post(
		`${BASE_URL}/api/v1/sessions/${sessionId}/messages`,
		JSON.stringify({ content: `k6 turn req vu=${__VU} iter=${__ITER}`, stream: false }),
		{ headers: AUTH_HEADERS, responseType: "text" },
	);
	recordStatus(postRes.status);
	check(postRes, {
		"post message status 200": (r) => r.status === 200,
	});

	const listRes = http.get(`${BASE_URL}/api/v1/sessions/${sessionId}/messages?limit=20`, {
		headers: { Authorization: `Bearer ${API_KEY}` },
		responseType: "text",
	});
	recordStatus(listRes.status);
	check(listRes, {
		"list messages status 200": (r) => r.status === 200,
	});
}

export function handleSummary(data) {
	const reqs = data.metrics.http_reqs?.values || {};
	const dur = data.metrics.http_req_duration?.values || {};
	const failed = data.metrics.http_req_failed?.values || {};
	const s2 = data.metrics.lc_status_2xx?.values?.count || 0;
	const s429 = data.metrics.lc_status_429?.values?.count || 0;
	const s5xx = data.metrics.lc_status_5xx?.values?.count || 0;
	const sOther = data.metrics.lc_status_other?.values?.count || 0;
	const summary = {
		scenario: SCENARIO,
		vus: VUS,
		duration: DURATION,
		sessionCount: SESSION_COUNT,
		totalReqs: reqs.count || 0,
		rps: Number((reqs.rate || 0).toFixed(2)),
		p50Ms: Number((dur.med || 0).toFixed(2)),
		p95Ms: Number((dur["p(95)"] || 0).toFixed(2)),
		p99Ms: Number((dur["p(99)"] || 0).toFixed(2)),
		avgMs: Number((dur.avg || 0).toFixed(2)),
		maxMs: Number((dur.max || 0).toFixed(2)),
		failedRate: Number(((failed.rate || 0) * 100).toFixed(3)),
		status2xx: s2,
		status429: s429,
		status5xx: s5xx,
		statusOther: sOther,
	};
	return {
		stdout: `${JSON.stringify(summary, null, 2)}\n__K6_SUMMARY__:${JSON.stringify(summary)}\n`,
	};
}
