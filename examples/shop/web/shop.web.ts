import { webApp } from "telos/web";

export const shopWeb = webApp("Shop", {
	api: "/api",
	local: { command: ["bun", "run", "dev"], port: 5173 },
});
