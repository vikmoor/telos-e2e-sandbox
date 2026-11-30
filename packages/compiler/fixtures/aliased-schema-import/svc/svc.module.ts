import { defineModule } from "telos/module";
import { x } from "./features/x/x.api.ts";

export default defineModule({ name: "svc", endpoints: { x } });
