import { configureBrowserApi } from "telos/browser";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";

configureBrowserApi({ baseUrl: "/api" });

const root = document.getElementById("root");
if (!root) throw new Error("No #root element");
createRoot(root).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
