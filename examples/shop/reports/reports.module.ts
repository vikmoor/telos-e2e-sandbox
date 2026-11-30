import { defineModule } from "telos/module";
import { reportsDb } from "./database/reports.database.ts";
import { snapshotRepository } from "./database/repositories/snapshots.repository.ts";
import { recordSalesSnapshot } from "./features/recordSalesSnapshot/recordSalesSnapshot.api.ts";
import { salesSummary } from "./features/salesSummary/salesSummary.api.ts";

export default defineModule({
	name: "reports",
	endpoints: { salesSummary, recordSalesSnapshot },
	databases: [reportsDb],
	repositories: [snapshotRepository],
});
