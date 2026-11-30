/**
 * The bookkeeping that keeps a reading from going stale behind an edit:
 * each edit's start and end moves the generation on, and a reading counts
 * only if it was asked for in the generation it answers in, with no edit
 * still in flight. Pure, so it can be tested apart from React.
 */
export class Freshness {
	#generation = 0;
	#inFlight = 0;
	/** An edit started: whatever was read or is being read is stale. */
	start() {
		this.#generation++;
		this.#inFlight++;
	}
	/** An edit ended: what is read from now on may count. */
	end() {
		this.#generation++;
		this.#inFlight = Math.max(0, this.#inFlight - 1);
	}
	/** A ticket for a reading asked for now. */
	ask(): number {
		return this.#generation;
	}
	/** Whether a reading asked for with `ticket` says how things stand now. */
	fresh(ticket: number): boolean {
		return ticket === this.#generation && this.#inFlight === 0;
	}
	/** Whether an edit is on its way. */
	get editing(): boolean {
		return this.#inFlight > 0;
	}
}
