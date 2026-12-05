import { type IntervalHistogram, monitorEventLoopDelay } from "node:perf_hooks";

export type MetricLabels = Readonly<Record<string, string>>;

interface MetricDefinition {
	name: string;
	help: string;
	type: "counter" | "gauge" | "histogram";
	buckets?: readonly number[];
}

interface HistogramSample {
	buckets: number[];
	sum: number;
	count: number;
}

const DEFAULT_DURATION_BUCKETS: readonly number[] = [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 15, 30, 60, 120, 300];

function labelKey(labels: MetricLabels): string {
	const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
	return JSON.stringify(entries);
}

function escapeLabelValue(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function formatLabels(labels: MetricLabels, extra?: ReadonlyArray<[string, string]>): string {
	const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
	if (extra) {
		for (const item of extra) entries.push(item);
	}
	if (entries.length === 0) return "";
	return `{${entries.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(",")}}`;
}

export class MetricsRegistry {
	private readonly definitions = new Map<string, MetricDefinition>();
	private readonly counters = new Map<string, Map<string, { labels: MetricLabels; value: number }>>();
	private readonly gauges = new Map<string, Map<string, { labels: MetricLabels; value: number }>>();
	private readonly histograms = new Map<string, Map<string, { labels: MetricLabels; sample: HistogramSample }>>();

	private loopHistogram: IntervalHistogram | undefined;
	private loopTimer: NodeJS.Timeout | undefined;

	constructor() {
		this.registerCounter("lightclaw_runs_total", "Total agent runs finished by stop reason");
		this.registerHistogram(
			"lightclaw_run_duration_seconds",
			"Agent run duration in seconds",
			DEFAULT_DURATION_BUCKETS,
		);
		this.registerGauge("lightclaw_active_runs", "Currently active agent runs");
		this.registerGauge("lightclaw_scheduler_waiting_runs", "Currently waiting runs in global scheduler");
		this.registerHistogram(
			"lightclaw_scheduler_wait_seconds",
			"Global run scheduler wait duration in seconds",
			[0.001, 0.01, 0.05, 0.1, 0.5, 1, 5, 15, 30, 60],
		);
		this.registerCounter("lightclaw_tool_calls_total", "Total tool calls by tool, decision, and outcome");
		this.registerHistogram(
			"lightclaw_tool_duration_seconds",
			"Tool call duration in seconds",
			[0.001, 0.005, 0.02, 0.05, 0.1, 0.5, 1, 5, 30],
		);
		this.registerCounter("lightclaw_model_attempts_total", "Total model attempts by provider, model, and status");
		this.registerCounter("lightclaw_model_cost_usd_total", "Accumulated model usage cost in USD");
		this.registerGauge("lightclaw_mcp_servers_status", "Configured MCP servers by serverId and status");
		this.registerGauge("lightclaw_event_loop_lag_seconds", "Node.js event loop p99 lag in seconds");
		this.registerGauge("lightclaw_process_resident_memory_bytes", "Resident set size in bytes");
		this.registerGauge("lightclaw_process_uptime_seconds", "Process uptime in seconds");
		this.registerCounter(
			"lightclaw_http_requests_total",
			"Total HTTP requests by method, route template, and status",
		);
		this.registerHistogram(
			"lightclaw_http_request_duration_seconds",
			"HTTP request duration in seconds by method, route template, and status",
			[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30, 60],
		);
		this.registerGauge("lightclaw_sse_active_connections", "Currently active SSE streaming connections");
		this.registerGauge("lightclaw_db_pool_connections", "MySQL connection pool connection counts by state");
		this.registerCounter("lightclaw_db_pool_enqueued_total", "Total MySQL pool connection wait enqueue events");
		this.registerCounter("lightclaw_rate_limit_hits_total", "Total HTTP rate-limiter checks by result");
		this.registerCounter("lightclaw_idempotency_hits_total", "Total HTTP Idempotency-Key lookups by outcome");
		this.registerCounter(
			"lightclaw_session_lock_acquisitions_total",
			"Total session lock operations by mode and result",
		);
		this.setGauge("lightclaw_sse_active_connections", 0);
	}

	registerCounter(name: string, help: string): void {
		this.definitions.set(name, { name, help, type: "counter" });
		if (!this.counters.has(name)) this.counters.set(name, new Map());
	}

	registerGauge(name: string, help: string): void {
		this.definitions.set(name, { name, help, type: "gauge" });
		if (!this.gauges.has(name)) this.gauges.set(name, new Map());
	}

	registerHistogram(name: string, help: string, buckets: readonly number[] = DEFAULT_DURATION_BUCKETS): void {
		const sorted = [...buckets].sort((a, b) => a - b);
		this.definitions.set(name, { name, help, type: "histogram", buckets: sorted });
		if (!this.histograms.has(name)) this.histograms.set(name, new Map());
	}

	incCounter(name: string, labels: MetricLabels = {}, delta = 1): void {
		const series = this.counters.get(name);
		if (!series || !Number.isFinite(delta) || delta < 0) return;
		const key = labelKey(labels);
		const existing = series.get(key);
		if (existing) existing.value += delta;
		else series.set(key, { labels: { ...labels }, value: delta });
	}

	setGauge(name: string, value: number, labels: MetricLabels = {}): void {
		const series = this.gauges.get(name);
		if (!series || !Number.isFinite(value)) return;
		const key = labelKey(labels);
		series.set(key, { labels: { ...labels }, value });
	}

	observeHistogram(name: string, value: number, labels: MetricLabels = {}): void {
		const def = this.definitions.get(name);
		const series = this.histograms.get(name);
		if (!def || def.type !== "histogram" || !series || !Number.isFinite(value) || value < 0) return;
		const buckets = def.buckets ?? DEFAULT_DURATION_BUCKETS;
		const key = labelKey(labels);
		let entry = series.get(key);
		if (!entry) {
			entry = {
				labels: { ...labels },
				sample: { buckets: new Array<number>(buckets.length).fill(0), sum: 0, count: 0 },
			};
			series.set(key, entry);
		}
		entry.sample.sum += value;
		entry.sample.count += 1;
		for (let i = 0; i < buckets.length; i++) {
			if (value <= buckets[i]) entry.sample.buckets[i] += 1;
		}
	}

	startEventLoopMonitor(intervalMs = 2_000): void {
		if (this.loopTimer) return;
		const histogram = monitorEventLoopDelay({ resolution: 20 });
		histogram.enable();
		this.loopHistogram = histogram;
		const sample = () => {
			const p99Seconds = Math.max(0, histogram.percentile(99) / 1e9);
			this.setGauge("lightclaw_event_loop_lag_seconds", Number.isFinite(p99Seconds) ? p99Seconds : 0);
			histogram.reset();
		};
		this.loopTimer = setInterval(sample, intervalMs);
		this.loopTimer.unref();
	}

	stopEventLoopMonitor(): void {
		if (this.loopTimer) {
			clearInterval(this.loopTimer);
			this.loopTimer = undefined;
		}
		if (this.loopHistogram) {
			this.loopHistogram.disable();
			this.loopHistogram = undefined;
		}
	}

	renderPrometheus(): string {
		this.setGauge("lightclaw_process_resident_memory_bytes", process.memoryUsage().rss);
		this.setGauge("lightclaw_process_uptime_seconds", process.uptime());

		const lines: string[] = [];
		for (const def of this.definitions.values()) {
			lines.push(`# HELP ${def.name} ${def.help}`);
			lines.push(`# TYPE ${def.name} ${def.type}`);
			if (def.type === "counter") {
				const series = this.counters.get(def.name);
				if (series) {
					for (const entry of series.values()) {
						lines.push(`${def.name}${formatLabels(entry.labels)} ${entry.value}`);
					}
				}
			} else if (def.type === "gauge") {
				const series = this.gauges.get(def.name);
				if (series) {
					for (const entry of series.values()) {
						lines.push(`${def.name}${formatLabels(entry.labels)} ${entry.value}`);
					}
				}
			} else {
				const series = this.histograms.get(def.name);
				const buckets = def.buckets ?? DEFAULT_DURATION_BUCKETS;
				if (series) {
					for (const entry of series.values()) {
						for (let i = 0; i < buckets.length; i++) {
							lines.push(
								`${def.name}_bucket${formatLabels(entry.labels, [["le", String(buckets[i])]])} ${entry.sample.buckets[i]}`,
							);
						}
						lines.push(`${def.name}_bucket${formatLabels(entry.labels, [["le", "+Inf"]])} ${entry.sample.count}`);
						lines.push(`${def.name}_sum${formatLabels(entry.labels)} ${entry.sample.sum}`);
						lines.push(`${def.name}_count${formatLabels(entry.labels)} ${entry.sample.count}`);
					}
				}
			}
		}
		return `${lines.join("\n")}\n`;
	}
}
