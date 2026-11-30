import { constructAdapter } from "telos/testing";
import { expect, it } from "vitest";
import { FakeProbe } from "./probe.fake.ts";
import { probe } from "./probe.port.ts";

it("the fake answers from its table and reports unknown urls as down", async () => {
	const fake = new FakeProbe();
	fake.up("http://a");
	fake.down("http://b", "timeout");
	expect(await fake.get("http://a")).toMatchObject({ ok: true, status: 200 });
	expect(await fake.get("http://b")).toEqual({ ok: false, detail: "timeout" });
	expect((await fake.get("http://c")).ok).toBe(false);
});

it("the fetch adapter constructs and reports an unreachable url as down", async () => {
	const live = await constructAdapter(probe, "default");
	const result = await live.get("http://127.0.0.1:1");
	expect(result.ok).toBe(false);
});
