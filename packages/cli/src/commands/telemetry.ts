import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { compileApplication } from "@telos/compiler";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { dispatch, printInvocation } from "../invocation.ts";

export const audit: Command = {
	name: "audit",
	summary: "Inspect committed audit records",
	help: "telos audit list <log> [--subject type:id] [--actor type:id] [--tenant id] | inspect <log> <id> [--stage name]",
	async run({ root, args }) {
		const {
			flags,
			positionals: [action, log, id],
		} = parseArgs(args);
		if (!log || !(action === "list" || (action === "inspect" && id)))
			throw new Error(audit.help);
		const db = compileApplication(root).databases.find((db) =>
			db.auditLogs?.includes(log),
		);
		if (!db) throw new Error("Unknown audit log.");
		printInvocation(
			await dispatch(root, flags.stage, {
				action: action === "list" ? "audit.list" : "audit.inspect",
				log,
				module: db.module,
				...(id ? { id } : {}),
				...(flags.actor ? { actor: flags.actor } : {}),
				...(flags.subject ? { subject: flags.subject } : {}),
				...(flags.tenant ? { tenant: flags.tenant } : {}),
			}),
		);
	},
};
type LoggedSpan = {
	spanId: string;
	parentSpanId?: string;
	start: number;
	kind: string;
	target: string;
	status: string;
	durationMs: number;
	attributes?: {
		attempt?: number;
		decision?: string;
		queueDelayMs?: number;
		destinationRuntime?: string;
	};
};

function showTrace(rows: readonly LoggedSpan[]) {
	const ids = new Set(rows.map((row) => row.spanId));
	const children = new Map<string, LoggedSpan[]>();
	for (const row of rows) {
		const parent =
			row.parentSpanId && ids.has(row.parentSpanId) ? row.parentSpanId : "";
		const group = children.get(parent) ?? [];
		group.push(row);
		children.set(parent, group);
	}
	const shown = new Set<string>();
	const visit = (row: LoggedSpan, depth: number) => {
		if (shown.has(row.spanId)) return;
		shown.add(row.spanId);
		const attempt = row.attributes?.attempt;
		const wait = row.attributes?.queueDelayMs;
		const destination = row.attributes?.destinationRuntime;
		console.log(
			`${"  ".repeat(depth)}${row.kind} ${row.target}${destination ? ` → ${destination}` : ""}${attempt ? ` (attempt ${attempt})` : ""}  ${row.attributes?.decision ?? row.status}  ${row.durationMs} ms${wait === undefined ? "" : ` (queued ${wait} ms)`}`,
		);
		for (const child of children.get(row.spanId) ?? []) visit(child, depth + 1);
	};
	for (const root of children.get("") ?? []) visit(root, 0);
}
export const traces: Command = {
	name: "traces",
	summary: "Inspect correlated spans from runtime logs",
	help: "telos traces inspect <trace-id> [--file spans.jsonl] [--json] (defaults to stdin)",
	async run({ args }) {
		const {
			flags,
			positionals: [action, id],
		} = parseArgs(args);
		if (action !== "inspect" || !id || !/^[a-f0-9]{32}$/.test(id))
			throw new Error(traces.help);
		const rows: LoggedSpan[] = [];
		for await (const line of createInterface({
			input: flags.file ? createReadStream(flags.file) : process.stdin,
		})) {
			try {
				const record = JSON.parse(line);
				if (record?.signal === "telos.span" && record.traceId === id)
					rows.push(record);
			} catch {}
		}
		rows.sort((a, b) => a.start - b.start);
		if (flags.json) console.log(JSON.stringify(rows, null, 2));
		else if (rows.length) showTrace(rows);
		else
			throw new Error("No spans found for this trace ID in the supplied logs.");
	},
};
