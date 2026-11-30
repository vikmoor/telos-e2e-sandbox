import { webApp } from "telos/web";

export const consoleWeb = webApp("Console", {
	api: "/api",
	local: { command: ["bun", "run", "dev"], port: 5174 },
});
