import react from "@vitejs/plugin-react";
import { telosVite } from "telos/vite";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [react()],
	...telosVite(import.meta.dirname),
});
