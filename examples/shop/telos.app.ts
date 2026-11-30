import { defineApplication } from "telos/app";
import reports from "./reports/reports.module.ts";
import shop from "./shop/shop.module.ts";
import { shopWeb } from "./web/shop.web.ts";

export default defineApplication({
	name: "shop",
	modules: [reports, shop],
	webApps: [shopWeb],
});
