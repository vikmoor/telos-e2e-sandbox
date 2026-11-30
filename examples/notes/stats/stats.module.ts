import { defineModule } from "telos/module";
import { summary } from "./features/summary/summary.api.ts";

export default defineModule({ name: "stats", endpoints: { summary } });
