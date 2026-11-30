import { describe, expect, it } from "vitest";
import { unimplemented } from "../api/index.ts";
import { constructPort, port } from "../port/index.ts";
import { recordingPort } from "./port.ts";

interface Payments {
	charge(orderId: string, amountCents: number): Promise<{ receiptId: string }>;
	refund(receiptId: string): Promise<void>;
}

describe("recordingPort", () => {
	it("records calls, delegates to optional stubs, and resets cleanly", async () => {
		const payments = recordingPort<Payments>({
			charge: async (orderId, _amount) => ({ receiptId: `rcpt-${orderId}` }),
		});

		const receipt = await payments.port.charge("ord-1", 500);
		expect(receipt).toEqual({ receiptId: "rcpt-1".replace("1", "ord-1") });
		await payments.port.refund("rcpt-ord-1");

		expect(payments.calls).toEqual([
			{ method: "charge", args: ["ord-1", 500] },
			{ method: "refund", args: ["rcpt-ord-1"] },
		]);
		expect(payments.callsTo("charge")).toEqual([["ord-1", 500]]);
		expect(payments.callsTo("refund")).toEqual([["rcpt-ord-1"]]);

		payments.clear();
		expect(payments.calls).toEqual([]);
	});

	it("constructs unimplemented ports lazily in test mode so unrelated tests can boot", async () => {
		const handle = port<Payments>("Payments", unimplemented("stripe pending"));
		const testInstance = await constructPort(handle, "test");
		await expect(testInstance.charge("ord-1", 500)).rejects.toMatchObject({
			code: "unimplemented",
			status: 501,
		});
		await expect(constructPort(handle, "default")).rejects.toMatchObject({
			code: "unimplemented",
			status: 501,
		});
	});
});
