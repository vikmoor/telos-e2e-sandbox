import { beforeEach, describe } from "vitest";

export type ContractCases<R> = (repo: () => R) => void;

export type ContractTarget<R> = {
	/** Build a fresh implementation for each test. */
	readonly create: () => R | Promise<R>;
	readonly dispose?: () => void | Promise<void>;
};

/**
 * Define the behavior every implementation of an interface must share, then
 * run the same cases against each implementation: a repository against the
 * database and against its fake, a port against its live adapter and its
 * fake. This is what keeps a fake honest.
 *
 * ```ts
 * const contract = repositoryContract<NoteRepository>((repo) => {
 *   it("returns null for a missing id", async () => expect(await repo().find("x")).toBeNull());
 * });
 * contract.verify("drizzle", { create: async () => { app = await createTestApp(); return noteRepository; }, dispose: () => app.dispose() });
 * contract.verify("fake", { create: () => noteRepository.fake({ ... }) });
 * ```
 */
export function contract<R>(cases: ContractCases<R>): {
	verify(label: string, target: ContractTarget<R>): void;
} {
	return {
		verify(label, target) {
			describe(label, () => {
				let current: R | undefined;
				beforeEach(async () => {
					await target.dispose?.();
					current = await target.create();
					return async () => {
						await target.dispose?.();
						current = undefined;
					};
				});
				cases(() => {
					if (!current)
						throw new Error(
							"Repository contract: no implementation is active.",
						);
					return current;
				});
			});
		},
	};
}

/** @deprecated Use `contract`. */
export const repositoryContract = contract;
