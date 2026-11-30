import { api } from "telos/api";
import {
	type SalesSnapshot,
	snapshotRepository,
} from "~reports/database/repositories/snapshots.repository.ts";
import { reports } from "~telos/clients";

export const recordSalesSnapshot = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/reports/sales/snapshots",
	},
	async (): Promise<SalesSnapshot> =>
		snapshotRepository.record(await reports.salesSummary()),
);
