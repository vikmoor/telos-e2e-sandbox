import { defineModule } from "telos/module";
import { x } from "./endpoint.ts";

export default defineModule({
	name: "svc",
	endpoints: { x },
});
