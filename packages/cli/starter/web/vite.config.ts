import { telosVite } from "telos/vite";
import { defineConfig } from "vite";

export default defineConfig(telosVite(import.meta.dirname));
