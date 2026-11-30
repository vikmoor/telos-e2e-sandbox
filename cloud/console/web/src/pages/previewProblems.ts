/**
 * A preview's problems, as the console's server words them, in one short
 * statement each. The server sends prose only for these (`previewProblems`
 * and the receipt's access problems), so the wording read here is pinned
 * by the canvas tests against the server's own sentences.
 */

/** Whether a problem says the preview is removed only by hand: not on expiry, nor when its pull request closes. */
export const removedByHand = (problem: string) =>
	/not removed automatically/u.test(problem);

/** One problem as what is wrong and what to do; the full wording sits behind it. */
export function problemSummary(problem: string): string {
	if (removedByHand(problem))
		return "It is not removed when it expires or its pull request closes. Remove it below when you are done with it.";
	const gone =
		/database (\S+)(?: \(\S+\))? in \S+, is no longer on record/u.exec(problem);
	if (gone)
		return `The ${gone[1]} database its deploy used is gone. Deploy it again.`;
	const unconfirmed = /reaches through database (\S+)/u.exec(problem);
	if (unconfirmed && /cannot be confirmed/u.test(problem))
		return `What it reaches for ${unconfirmed[1]} cannot be confirmed until it is deployed again.`;
	const changed = /database (\S+).*changed after/u.exec(problem);
	if (changed)
		return `${changed[1]} changed since it was deployed. Deploy it again to use the new one.`;
	if (/blocked for repair|disagree/u.test(problem))
		return "Its records disagree, so it cannot be deployed. Remove it to start again.";
	// Otherwise the first sentence, which says what is wrong.
	const [first = problem] = problem.split(/(?<=[.:])\s/u);
	return first.replace(/:$/u, ".");
}
