import { defineModule } from "telos/module";
import { x } from "./x.api.ts";

export default defineModule({ name: "svc", endpoints: { x } });
