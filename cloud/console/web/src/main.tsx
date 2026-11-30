import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createConsoleRouter } from "./consoleRouter.tsx";
import { configure } from "./session.ts";
import "./styles.css";

configure();
const router = createConsoleRouter();

const root = document.getElementById("root");
if (!root) throw new Error("No #root element");
createRoot(root).render(
	<StrictMode>
		<RouterProvider router={router} />
	</StrictMode>,
);
