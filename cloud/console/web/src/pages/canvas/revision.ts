/**
 * The one settings revision a canvas writes with. Every edit the canvas
 * makes to the project's settings (a binding, what a service runs on, a
 * Revert, an Undo or Redo of either, what previews get) is saved naming the
 * revision it was made from, and the server refuses one made from an older
 * revision. Each of those writes goes through here, one at a time, and
 * each answer's revision becomes the one the next write names, so no
 * sequence of the canvas's own edits can be refused as stale.
 *
 * Readings of the settings (the configuration, the application) carry the
 * revision too; one is believed only when no write started or ended after
 * it was asked for, so a reading already on its way when a write lands
 * never puts an older revision back.
 *
 * When a write is refused all the same (someone else saved settings
 * meanwhile), the newest revision is fetched and the write is tried once
 * more, but only when its caller says it still applies to the settings as
 * they are now; otherwise it is refused with a `RevisionConflict`.
 */
export class SettingsRevision {
	#known: string | null = null;
	/** Bumped as each write starts and as it ends. */
	#epoch = 0;
	#writing = 0;
	#queue: Promise<unknown> = Promise.resolve();
	readonly #fetch: () => Promise<string>;
	readonly #changed: (revision: string | null) => void;

	constructor({
		fetch,
		changed = () => undefined,
	}: {
		/** Read the settings' revision as stored now. */
		readonly fetch: () => Promise<string>;
		/** Told whenever the revision known changes. */
		readonly changed?: (revision: string | null) => void;
	}) {
		this.#fetch = fetch;
		this.#changed = changed;
	}

	/** The newest revision known: the last write's, or a reading made since. */
	get known(): string | null {
		return this.#known;
	}

	/** A write is on its way, or waiting for one. */
	get writing(): boolean {
		return this.#writing > 0;
	}

	#set(revision: string | null) {
		if (revision === this.#known) return;
		this.#known = revision;
		this.#changed(revision);
	}

	/** Take a token before asking for a reading; give it back with the reading's revision (`read`). */
	reading(): number | null {
		return this.#writing > 0 ? null : this.#epoch;
	}

	/** A reading's revision, believed only when no write started or ended since it was asked for. */
	read(revision: string, token: number | null): void {
		if (token !== null && token === this.#epoch && this.#writing === 0)
			this.#set(revision);
	}

	/**
	 * Save something, naming the newest revision: `run` is given it and
	 * answers with the revision the save made. Writes run one at a time, in
	 * the order asked. A conflict fetches the newest revision and runs once
	 * more if `stillApplies` says the edit can be made on the settings as
	 * they are now; otherwise it rejects with a `RevisionConflict`.
	 */
	write<T extends { readonly revision?: string | undefined } | undefined>(
		run: (revision: string) => Promise<T>,
		stillApplies?: () => Promise<boolean>,
	): Promise<T> {
		const turn = this.#queue.then(async () => {
			this.#writing++;
			this.#epoch++;
			try {
				if (this.#known === null) this.#set(await this.#fetch());
				try {
					return this.#took(await run(this.#known ?? ""));
				} catch (failure) {
					if (!isConflict(failure)) throw failure;
					this.#set(await this.#fetch());
					if (!stillApplies || !(await stillApplies()))
						throw new RevisionConflict(messageOf(failure));
					return this.#took(await run(this.#known ?? ""));
				}
			} finally {
				this.#writing--;
				this.#epoch++;
			}
		});
		this.#queue = turn.catch(() => undefined);
		return turn;
	}

	#took<T extends { readonly revision?: string | undefined } | undefined>(
		answer: T,
	): T {
		if (answer?.revision) this.#set(answer.revision);
		return answer;
	}
}

/** A save refused because someone else changed the settings, in a way the edit no longer applies to. */
export class RevisionConflict extends Error {
	constructor(message: string) {
		super(message || "Settings changed elsewhere. Reload them and try again.");
		this.name = "RevisionConflict";
	}
}

/** Whether a failure is the server refusing a stale revision. */
export const isConflict = (failure: unknown): boolean => {
	if (failure instanceof RevisionConflict) return true;
	const { code, status } = (failure ?? {}) as {
		readonly code?: unknown;
		readonly status?: unknown;
	};
	return code === "conflict" || status === 409;
};

const messageOf = (failure: unknown) =>
	failure instanceof Error ? failure.message : String(failure);
