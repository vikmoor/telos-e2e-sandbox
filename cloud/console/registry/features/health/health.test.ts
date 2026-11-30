import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { FakeProbe } from "~registry/ports/probe/probe.fake.ts";
import { call, receiptOf, SESSION_KEY } from "~registry/testing/support.ts";
import type { HealthCheck } from "./health.api.ts";

const probe = new FakeProbe();
const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Probe: probe, Host: host },
});

it("probes every runtime health route and web app url in the current receipt", async () => {
	await putStoredReceipt(host.records, "shop", receiptOf());
	probe.up("https://api.example.test/__telos/health");
	probe.down("https://shop.example.test", "HTTP 503");
	const health = await call<{ checks: HealthCheck[] }>(
		app,
		"GET",
		"/projects/shop/environments/dev/health",
	);
	expect(health.body.checks).toEqual([
		{
			kind: "runtime",
			name: "application",
			url: "https://api.example.test/__telos/health",
			ok: true,
			detail: "HTTP 200",
		},
		{
			kind: "webApp",
			name: "Shop",
			url: "https://shop.example.test",
			ok: false,
			detail: "HTTP 503",
		},
	]);
});

it("has nothing to probe on an environment with no current deploy", async () => {
	expect(
		(await call(app, "GET", "/projects/shop/environments/prod/health")).status,
	).toBe(404);
});
