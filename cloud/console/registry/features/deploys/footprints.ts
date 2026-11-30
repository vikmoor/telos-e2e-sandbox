import {
	type DeploymentFootprint,
	type DeploymentReceipt,
	outstandingFootprints,
} from "telos/platform";
import { hostPort } from "~registry/ports/host/host.port.ts";

/**
 * The footprints the console counts: the host's stored ones (each written
 * by a deploy or removal attempt of its own), still outstanding
 * (`outstandingFootprints`) against the current receipts (`read`, the
 * host's when not given). What
 * `instanceDeletionProblems` (through its context), the removal inventory,
 * and the live state of a target (`unresolvedAttempt`) read in the
 * console: the same records the CLI and a resource job's worker read.
 */
export async function projectFootprints(
	project: string,
	read: {
		readonly receipts?: readonly DeploymentReceipt[];
	} = {},
): Promise<readonly DeploymentFootprint[]> {
	const [stored, receipts] = await Promise.all([
		hostPort.records.listFootprints(project),
		read.receipts ?? hostPort.records.listReceipts(project),
	]);
	return outstandingFootprints(stored, receipts);
}
