import type { Api, Model, Usage } from "@mariozechner/pi-ai";

export interface ModelPriceRate {
	/** Price per 1,000,000 uncached input tokens. */
	input: number;
	/** Price per 1,000,000 output tokens. */
	output: number;
	/** Price per 1,000,000 cache-read input tokens (defaults to input rate when omitted). */
	cacheRead?: number;
	/** Price per 1,000,000 cache-write input tokens (defaults to input rate when omitted). */
	cacheWrite?: number;
	/** Optional multiplier (e.g. 0.5 for off-peak billing windows). */
	multiplier?: number;
}

export type ModelPricingMap = Record<string, ModelPriceRate>;

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

function nonNegativeFinite(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new Error(`LIGHTCLAW_MODEL_PRICING_JSON 字段 ${field} 必须是非负有限数字`);
	}
	return value;
}

export function parseModelPricingJson(raw: string | undefined): ModelPricingMap | undefined {
	if (raw === undefined || !raw.trim()) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new Error(
			`LIGHTCLAW_MODEL_PRICING_JSON 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("LIGHTCLAW_MODEL_PRICING_JSON 必须是 JSON 对象");
	}
	const result: ModelPricingMap = {};
	for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
		if (!key.trim()) throw new Error("LIGHTCLAW_MODEL_PRICING_JSON 包含空模型键");
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw new Error(`LIGHTCLAW_MODEL_PRICING_JSON 条目 ${key} 必须是对象`);
		}
		const record = entry as Record<string, unknown>;
		const input = nonNegativeFinite(record.input, `${key}.input`);
		const output = nonNegativeFinite(record.output, `${key}.output`);
		const cacheRead =
			record.cacheRead !== undefined ? nonNegativeFinite(record.cacheRead, `${key}.cacheRead`) : undefined;
		const cacheWrite =
			record.cacheWrite !== undefined ? nonNegativeFinite(record.cacheWrite, `${key}.cacheWrite`) : undefined;
		const multiplier =
			record.multiplier !== undefined ? nonNegativeFinite(record.multiplier, `${key}.multiplier`) : undefined;
		result[key.trim()] = { input, output, cacheRead, cacheWrite, multiplier };
	}
	return result;
}

export function resolvePricingRate(
	model: Pick<Model<Api>, "provider" | "id" | "cost">,
	overrides?: ModelPricingMap,
): ModelPriceRate {
	const exact = overrides?.[`${model.provider}/${model.id}`] ?? overrides?.[model.id] ?? overrides?.["*"];
	if (exact) return exact;
	return {
		input: model.cost.input,
		output: model.cost.output,
		cacheRead: model.cost.cacheRead,
		cacheWrite: model.cost.cacheWrite,
	};
}

export function computeUsageCost(
	usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">,
	rate: ModelPriceRate,
): Usage["cost"] {
	const factor = rate.multiplier ?? 1;
	const cacheReadRate = rate.cacheRead ?? rate.input;
	const cacheWriteRate = rate.cacheWrite ?? rate.input;
	const input = (usage.input / 1_000_000) * rate.input * factor;
	const output = (usage.output / 1_000_000) * rate.output * factor;
	const cacheRead = (usage.cacheRead / 1_000_000) * cacheReadRate * factor;
	const cacheWrite = (usage.cacheWrite / 1_000_000) * cacheWriteRate * factor;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		total: input + output + cacheRead + cacheWrite,
	};
}

export function accumulateUsage(
	totals: UsageTotals,
	usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "cost">,
	model: Pick<Model<Api>, "provider" | "id" | "cost">,
	overrides?: ModelPricingMap,
): void {
	const hasOverride = Boolean(
		overrides?.[`${model.provider}/${model.id}`] ?? overrides?.[model.id] ?? overrides?.["*"],
	);
	const resolvedCost = hasOverride
		? computeUsageCost(usage, resolvePricingRate(model, overrides))
		: usage.cost.total > 0
			? usage.cost
			: computeUsageCost(usage, resolvePricingRate(model));

	totals.input += usage.input;
	totals.output += usage.output;
	totals.cacheRead += usage.cacheRead;
	totals.cacheWrite += usage.cacheWrite;
	totals.cost.input += resolvedCost.input;
	totals.cost.output += resolvedCost.output;
	totals.cost.cacheRead += resolvedCost.cacheRead;
	totals.cost.cacheWrite += resolvedCost.cacheWrite;
	totals.cost.total += resolvedCost.total;
}

/**
 * Weighted token count for run-level budget checks.
 * Cache reads default to weight 1 for strict token-count compatibility unless configured
 * (e.g. 0.1 when cache hits cost 90-98% less than uncached prefill).
 */
export function computeEffectiveBudgetTokens(
	totals: Pick<UsageTotals, "input" | "output" | "cacheRead" | "cacheWrite">,
	cacheReadWeight = 1,
): number {
	const weight = Number.isFinite(cacheReadWeight) && cacheReadWeight >= 0 ? cacheReadWeight : 1;
	return Math.ceil(totals.input + totals.output + totals.cacheWrite + totals.cacheRead * weight);
}

export function computeCacheHitRatio(totals: Pick<UsageTotals, "input" | "cacheRead" | "cacheWrite">): number {
	const totalInput = totals.input + totals.cacheRead + totals.cacheWrite;
	if (totalInput <= 0) return 0;
	return totals.cacheRead / totalInput;
}

export function hasReportedUsage(totals: UsageTotals): boolean {
	return (
		totals.input > 0 || totals.output > 0 || totals.cacheRead > 0 || totals.cacheWrite > 0 || totals.cost.total > 0
	);
}
