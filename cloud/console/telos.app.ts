import { defineApplication } from "telos/app";
import registry from "./registry/registry.module.ts";
import { consoleWeb } from "./web/console.web.ts";

export default defineApplication({
	name: "console",
	modules: [registry],
	webApps: [consoleWeb],
});
