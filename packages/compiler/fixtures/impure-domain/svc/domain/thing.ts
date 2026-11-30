import { sql } from "drizzle-orm";
import { fail, ok } from "telos/support";

export const thing = (n: number) => (n > 0 ? ok(sql`1`) : fail("negative"));
