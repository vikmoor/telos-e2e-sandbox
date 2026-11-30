import { describe, expect, it } from "vitest";
import {
	RevisionConflict,
	SettingsRevision,
} from "../../web/src/pages/canvas/revision.ts";

/**
 * A faithful fake of the settings document: every save names the revision
 * it was edited from, is refused with a 409 when that is not the stored
 * one, and answers with the new revision (as `saveSettings` does).
 */
class Server {
	revision = "r0";
	n = 0;
	bindings: Record<string, string> = { Analytics: "Analytics", Shop: "Shop" };
	memory: Record<string, number | null> = { application: null, worker: null };
	conflicts = 0;
	#save(revision: string) {
		if (revision !== this.revision) {
			this.conflicts++;
			throw Object.assign(
				new Error("Settings changed. Reload before saving."),
				{
					code: "conflict",
					status: 409,
				},
			);
		}
		this.revision = `r${++this.n}`;
		return { revision: this.revision };
	}
	async putBindings(databases: Record<string, string>, revision: string) {
		await tick();
		const saved = this.#save(revision);
		this.bindings = { ...databases };
		return saved;
	}
	async setMemory(part: string, memory: number | null, revision: string) {
		await tick();
		const saved = this.#save(revision);
		this.memory = { ...this.memory, [part]: memory };
		return saved;
	}
	/** Someone else's save, behind the canvas's back. */
	elsewhere() {
		this.revision = `r${++this.n}`;
	}
	async read() {
		await tick();
		return this.revision;
	}
}

const tick = () =>
	new Promise((resolve) => setTimeout(resolve, Math.random() * 3));

/** A tiny deterministic generator, so a failing sequence can be replayed. */
function random(seed: number) {
	let s = seed;
	return () => {
		s = (s * 1103515245 + 12345) % 2147483648;
		return s / 2147483648;
	};
}

type Step = {
	readonly undo: () => Promise<void>;
	readonly redo: () => Promise<void>;
};

describe("the canvas's one settings revision", () => {
	it("never conflicts with itself, whatever mix of binds, runs-on saves, reverts, undos, redos and stale readings", async () => {
		for (let seed = 1; seed <= 40; seed++) {
			const next = random(seed);
			const server = new Server();
			const revisions = new SettingsRevision({ fetch: () => server.read() });
			// The canvas's model of what it saved, and its history.
			const model = {
				bindings: { ...server.bindings },
				memory: { ...server.memory },
			};
			const past: Step[] = [];
			let future: Step[] = [];
			const bind = async (name: string, to: string) => {
				const databases = { ...model.bindings, [name]: to };
				await revisions.write((revision) =>
					server.putBindings(databases, revision),
				);
				model.bindings = databases;
			};
			const size = async (part: string, memory: number | null) => {
				await revisions.write((revision) =>
					server.setMemory(part, memory, revision),
				);
				model.memory = { ...model.memory, [part]: memory };
			};
			// Readings of the settings already on their way, landing at any time, before or after writes.
			const readings: Promise<void>[] = [];
			const startReading = () => {
				const token = revisions.reading();
				readings.push(
					server.read().then(async (revision) => {
						await tick();
						revisions.read(revision, token);
					}),
				);
			};
			for (let i = 0; i < 30; i++) {
				const roll = next();
				if (roll < 0.15) startReading();
				if (roll < 0.35) {
					const name = next() < 0.5 ? "Analytics" : "Shop";
					const was = model.bindings[name] ?? name;
					const to =
						was === name ? (name === "Shop" ? "Orders" : "Archive") : name;
					await bind(name, to);
					past.push({
						undo: () => bind(name, was),
						redo: () => bind(name, to),
					});
					future = [];
				} else if (roll < 0.6) {
					const part = next() < 0.5 ? "application" : "worker";
					const was = model.memory[part] ?? null;
					const to = [1024, 2048, 4096][Math.floor(next() * 3)] ?? 1024;
					await size(part, to);
					past.push({
						undo: () => size(part, was),
						redo: () => size(part, to),
					});
					future = [];
				} else if (roll < 0.7) {
					// Revert: put a service's size back as deployed (the default), as a step of its own.
					const part = next() < 0.5 ? "application" : "worker";
					const was = model.memory[part] ?? null;
					await size(part, null);
					past.push({
						undo: () => size(part, was),
						redo: () => size(part, null),
					});
					future = [];
				} else if (roll < 0.85) {
					const step = past.pop();
					if (step) {
						await step.undo();
						future.unshift(step);
					}
				} else {
					const step = future.shift();
					if (step) {
						await step.redo();
						past.push(step);
					}
				}
			}
			await Promise.all(readings);
			expect({ seed, conflicts: server.conflicts }).toEqual({
				seed,
				conflicts: 0,
			});
			expect(server.bindings).toEqual(model.bindings);
			expect(server.memory).toEqual(model.memory);
			expect(revisions.known).toBe(server.revision);
		}
	});

	it("runs writes one at a time, each naming the revision the one before it made", async () => {
		const server = new Server();
		const revisions = new SettingsRevision({ fetch: () => server.read() });
		await Promise.all([
			revisions.write((r) => server.putBindings({ Analytics: "Archive" }, r)),
			revisions.write((r) => server.setMemory("application", 2048, r)),
			revisions.write((r) => server.setMemory("worker", 1024, r)),
		]);
		expect(server.conflicts).toBe(0);
		expect(revisions.known).toBe("r3");
	});

	it("ignores a reading asked for before a write that has since landed", async () => {
		const server = new Server();
		const revisions = new SettingsRevision({ fetch: () => server.read() });
		const token = revisions.reading();
		await revisions.write((r) => server.setMemory("application", 2048, r));
		revisions.read("r0", token);
		expect(revisions.known).toBe("r1");
		revisions.read("r1", revisions.reading());
		expect(revisions.known).toBe("r1");
	});

	it("after someone else's save, tries once more when the edit still applies, and refuses when it does not", async () => {
		const server = new Server();
		const revisions = new SettingsRevision({ fetch: () => server.read() });
		await revisions.write((r) => server.setMemory("application", 2048, r));
		server.elsewhere();
		let asked = 0;
		await revisions.write(
			(r) => server.setMemory("application", 4096, r),
			async () => {
				asked++;
				return true;
			},
		);
		expect(asked).toBe(1);
		expect(server.memory.application).toBe(4096);
		server.elsewhere();
		await expect(
			revisions.write(
				(r) => server.setMemory("application", 1024, r),
				async () => false,
			),
		).rejects.toBeInstanceOf(RevisionConflict);
		expect(server.memory.application).toBe(4096);
		// The newest revision was fetched on the way: the next edit goes through.
		await revisions.write((r) => server.setMemory("application", 1024, r));
		expect(server.memory.application).toBe(1024);
	});

	it("passes on any other refusal as it is, and keeps writing after it", async () => {
		const server = new Server();
		const revisions = new SettingsRevision({ fetch: () => server.read() });
		await expect(
			revisions.write(() => Promise.reject(new Error("invalid"))),
		).rejects.toThrow("invalid");
		await revisions.write((r) => server.setMemory("worker", 2048, r));
		expect(server.conflicts).toBe(0);
	});
});
