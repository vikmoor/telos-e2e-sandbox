import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { generate } from "@telos/compiler";
import { SystemClock } from "telos/clock";
import { startApp } from "telos/internal/host";
import { logger } from "telos/internal/runtime";
import type { stress } from "telos/stress";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";

export const stressCommand: Command = {
	name: "stress",
	summary: "Run burst or fixed-rate scenarios against an isolated application",
	help: "telos stress [scenario-export] [--file telos.stress.ts] [--rate starts/sec] [--duration-ms ms] [--json]",
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		if (
			positionals.length > 1 ||
			Object.keys(flags).some(
				(k) => !["file", "rate", "duration-ms", "json"].includes(k),
			)
		)
			throw new Error(stressCommand.help);
		const manifest = generate(root).manifest;
		const exports = await import(
			resolve(root, flags.file ?? "telos.stress.ts")
		);
		const scenarios = Object.entries(exports).filter(
			(e): e is [string, ReturnType<typeof stress>] =>
				!!e[1] &&
				typeof e[1] === "object" &&
				"kind" in e[1] &&
				e[1].kind === "stress" &&
				(!positionals[0] || positionals[0] === e[0]),
		);
		if (!scenarios.length)
			throw new Error("No matching exported stress scenario.");
		const parent = join(root, ".telos", "stress");
		await mkdir(parent, { recursive: true });
		const dir = await mkdtemp(join(parent, "run-"));
		const reports = [];
		const previous = logger.level;
		logger.level = "silent";
		try {
			for (const [key, scenario] of scenarios) {
				const app = await startApp({
					root,
					manifest,
					mode: "test",
					clock: new SystemClock(),
					worker: false,
				});
				try {
					const { report, spans } = await scenario.execute(app, {
						...(flags.rate ? { rate: Number(flags.rate) } : {}),
						...(flags["duration-ms"]
							? { durationMs: Number(flags["duration-ms"]) }
							: {}),
					});
					const traceFile = join(dir, `${reports.length + 1}.jsonl`);
					await writeFile(
						traceFile,
						`${spans.map((s) => JSON.stringify(s)).join("\n")}\n`,
					);
					reports.push({ ...report, scenario: key, traceFile });
					if (!report.passed) process.exitCode = 1;
				} finally {
					await app.dispose();
				}
			}
		} finally {
			logger.level = previous;
		}
		const path = join(dir, "report.json");
		await writeFile(path, JSON.stringify(reports, null, 2));
		if (flags.json) console.log(JSON.stringify(reports, null, 2));
		else {
			for (const r of reports) {
				console.log(
					`${r.name}: ${r.passed ? "PASS" : "FAIL"} · ${r.started}/${r.planned} started · ${r.outcomes.accepted} accepted, ${r.outcomes.denied} denied, ${r.outcomes.error} errors · p95 ${r.latencyMs.p95?.toFixed(1) ?? "n/a"} ms`,
				);
				if (r.requestedPerSecond !== null)
					console.log(
						`Requested ${r.requestedPerSecond}/s, achieved ${r.achievedStartsPerSecond?.toFixed(1)}/s · ${r.missedDeadline} missed deadlines, ${r.missedConcurrency} concurrency-limited`,
					);
				for (const [worker, wait] of Object.entries(r.queueDelayMs))
					console.log(`${worker} · p95 queue delay ${wait.p95?.toFixed(1)} ms`);
				if (r.backlogDrainMs !== null)
					console.log(
						`Backlog drained in ${r.backlogDrainMs.toFixed(1)} ms · ${r.retries} retries`,
					);
				if (r.maxP95Ms !== null)
					console.log(
						`p95 threshold ≤ ${r.maxP95Ms} ms · ${r.latencyMs.p95 !== null && r.latencyMs.p95 <= r.maxP95Ms ? "PASS" : "FAIL"}`,
					);
				if (r.verificationError) console.error(r.verificationError);
				if (r.representativeTraceId)
					console.log(
						`telos traces inspect ${r.representativeTraceId} --file ${JSON.stringify(r.traceFile)}`,
					);
			}
			console.log(path);
		}
	},
};
