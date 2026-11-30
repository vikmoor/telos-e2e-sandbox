import * as auth from "./auth.ts";
import * as consoleTables from "./console.ts";

export * from "./auth.ts";
export * from "./console.ts";

export const schema = {
	...auth,
	...consoleTables,
};
