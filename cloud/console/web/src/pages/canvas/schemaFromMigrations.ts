export type SchemaColumn = {
	readonly name: string;
	readonly type: string;
	readonly nullable: boolean;
	readonly primaryKey: boolean;
	readonly defaultValue?: string | undefined;
	readonly addedInPr: boolean;
};

export type SchemaIndex = {
	readonly name: string;
	readonly unique: boolean;
	readonly definition: string;
	readonly addedInPr: boolean;
};

export type SchemaConstraint = {
	readonly name: string;
	readonly definition: string;
	readonly addedInPr: boolean;
};

export type SchemaTable = {
	readonly name: string;
	readonly columns: readonly SchemaColumn[];
	readonly droppedColumns: readonly string[];
	readonly indexes: readonly SchemaIndex[];
	readonly constraints: readonly SchemaConstraint[];
	readonly addedInPr: boolean;
	readonly updatedInPr: boolean;
};

export type ParsedDatabaseSchema = {
	readonly tables: readonly SchemaTable[];
	readonly droppedTables: readonly string[];
	readonly uninterpretedCount: number;
};

function stripSqlComments(sql: string): string {
	return sql
		.replace(/\/\*[\s\S]*?\*\//gu, "")
		.split("\n")
		.map((line) => {
			let inQuote = false;
			for (let i = 0; i < line.length - 1; i++) {
				if (line[i] === "'") inQuote = !inQuote;
				if (!inQuote && line[i] === "-" && line[i + 1] === "-") {
					return line.slice(0, i);
				}
			}
			return line;
		})
		.join("\n");
}

function splitStatements(sql: string): string[] {
	const cleaned = stripSqlComments(sql);
	const out: string[] = [];
	let cur = "";
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < cleaned.length; i++) {
		const ch = cleaned[i] ?? "";
		if (ch === "'" && !inDouble) inSingle = !inSingle;
		else if (ch === '"' && !inSingle) inDouble = !inDouble;
		if (ch === ";" && !inSingle && !inDouble) {
			const trimmed = cur.trim();
			if (trimmed) out.push(trimmed);
			cur = "";
		} else {
			cur += ch;
		}
	}
	const tail = cur.trim();
	if (tail) out.push(tail);
	return out;
}

function splitTopLevelCommas(body: string): string[] {
	const out: string[] = [];
	let cur = "";
	let depth = 0;
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < body.length; i++) {
		const ch = body[i] ?? "";
		if (ch === "'" && !inDouble) inSingle = !inSingle;
		else if (ch === '"' && !inSingle) inDouble = !inDouble;
		else if (!inSingle && !inDouble) {
			if (ch === "(") depth++;
			else if (ch === ")") depth = Math.max(0, depth - 1);
		}
		if (ch === "," && depth === 0 && !inSingle && !inDouble) {
			const trimmed = cur.trim();
			if (trimmed) out.push(trimmed);
			cur = "";
		} else {
			cur += ch;
		}
	}
	const tail = cur.trim();
	if (tail) out.push(tail);
	return out;
}

function unquoteIdent(raw: string): string {
	const trimmed = raw.trim();
	const dotParts = trimmed.split(".");
	const last = (dotParts[dotParts.length - 1] ?? trimmed).trim();
	return last.replace(/^"+|"+$/gu, "");
}

function parseColumnDef(def: string, addedInPr: boolean): SchemaColumn | null {
	const m = def.match(/^(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s+([\s\S]+)$/u);
	if (!m) return null;
	const name = m[1] ?? m[2] ?? "";
	const rest = (m[3] ?? "").trim();
	if (!name || !rest) return null;

	const primaryKey = /\bPRIMARY\s+KEY\b/iu.test(rest);
	const notNull = primaryKey || /\bNOT\s+NULL\b/iu.test(rest);

	const defaultMatch = rest.match(
		/\bDEFAULT\s+((?:'[^']*')|(?:[A-Za-z0-9_.]+\([^)]*\))|(?:[^\s,]+))/iu,
	);
	const defaultValue = defaultMatch?.[1]?.trim();

	const typePart = rest
		.replace(
			/\b(PRIMARY\s+KEY|NOT\s+NULL|NULL|DEFAULT\s+(?:'[^']*'|[A-Za-z0-9_.]+\([^)]*\)|[^\s,]+)|UNIQUE|CHECK\s*\([^)]*\)|REFERENCES\s+[\s\S]*|CONSTRAINT\s+[\s\S]*)$/giu,
			"",
		)
		.replace(/\b(PRIMARY\s+KEY|NOT\s+NULL|UNIQUE)\b/giu, "")
		.replace(/\bDEFAULT\s+(?:'[^']*'|[A-Za-z0-9_.]+\([^)]*\)|[^\s,]+)/giu, "")
		.replace(/\s+/gu, " ")
		.trim();

	return {
		name,
		type: typePart || "unknown",
		nullable: !notNull,
		primaryKey,
		...(defaultValue ? { defaultValue } : {}),
		addedInPr,
	};
}

function extractParenBody(stmt: string): string | null {
	const start = stmt.indexOf("(");
	const end = stmt.lastIndexOf(")");
	if (start < 0 || end <= start) return null;
	return stmt.slice(start + 1, end);
}

/**
 * Replay cumulative SQL migrations in order to derive the live database shape
 * (tables, columns, constraints, indexes), track drops, and count uninterpreted DDL.
 */
export function parseDatabaseSchema(
	migrations: readonly { readonly name: string; readonly sql: string }[],
	prMigrationNames: ReadonlySet<string> = new Set(),
): ParsedDatabaseSchema {
	type MutableTable = {
		name: string;
		columns: SchemaColumn[];
		droppedColumns: string[];
		indexes: SchemaIndex[];
		constraints: SchemaConstraint[];
		addedInPr: boolean;
		updatedInPr: boolean;
	};

	const tables = new Map<string, MutableTable>();
	const droppedTables: string[] = [];
	let uninterpretedCount = 0;

	for (const mig of migrations) {
		const isPrMig = prMigrationNames.has(mig.name);
		for (const stmt of splitStatements(mig.sql)) {
			const createTbl = stmt.match(
				/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"[^"]+"|\w+)(?:\.(?:"[^"]+"|\w+))?)\s*\(/iu,
			);
			if (createTbl?.[1]) {
				const tblName = unquoteIdent(createTbl[1]);
				const body = extractParenBody(stmt);
				const cols: SchemaColumn[] = [];
				const constraints: SchemaConstraint[] = [];
				const pkCols = new Set<string>();
				if (body) {
					for (const entry of splitTopLevelCommas(body)) {
						if (
							/^(CONSTRAINT|PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY)\b/iu.test(
								entry,
							)
						) {
							const pkMatch = entry.match(/PRIMARY\s+KEY\s*\(([^)]+)\)/iu);
							if (pkMatch?.[1]) {
								for (const col of pkMatch[1].split(",")) {
									pkCols.add(unquoteIdent(col));
								}
							}
							const cNameMatch = entry.match(
								/^CONSTRAINT\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s+([\s\S]+)$/iu,
							);
							constraints.push({
								name: cNameMatch?.[1] ?? cNameMatch?.[2] ?? "constraint",
								definition: (cNameMatch?.[3] ?? entry)
									.replace(/\s+/gu, " ")
									.trim(),
								addedInPr: isPrMig,
							});
						} else {
							const col = parseColumnDef(entry, isPrMig);
							if (col) cols.push(col);
						}
					}
				}
				const finalizedCols = cols.map((c) =>
					pkCols.has(c.name) ? { ...c, primaryKey: true, nullable: false } : c,
				);
				tables.set(tblName, {
					name: tblName,
					columns: finalizedCols,
					droppedColumns: [],
					indexes: [],
					constraints,
					addedInPr: isPrMig,
					updatedInPr: false,
				});
				continue;
			}

			const dropTbl = stmt.match(
				/^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?((?:"[^"]+"|\w+)(?:\.(?:"[^"]+"|\w+))?)/iu,
			);
			if (dropTbl?.[1]) {
				const tblName = unquoteIdent(dropTbl[1]);
				tables.delete(tblName);
				if (isPrMig) droppedTables.push(tblName);
				continue;
			}

			const alterTbl = stmt.match(
				/^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:"[^"]+"|\w+)(?:\.(?:"[^"]+"|\w+))?)\s+([\s\S]+)$/iu,
			);
			if (alterTbl?.[1] && alterTbl[2]) {
				const tblName = unquoteIdent(alterTbl[1]);
				const tbl = tables.get(tblName);
				if (!tbl) {
					uninterpretedCount++;
					continue;
				}
				for (const action of splitTopLevelCommas(alterTbl[2].trim())) {
					const addCol = action.match(
						/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]+)$/iu,
					);
					if (addCol?.[1] && !/^CONSTRAINT\b/iu.test(addCol[1])) {
						const col = parseColumnDef(addCol[1], isPrMig);
						if (col) {
							tbl.columns.push(col);
							if (isPrMig) tbl.updatedInPr = true;
							continue;
						}
					}

					const dropCol = action.match(
						/^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/iu,
					);
					if (dropCol) {
						const colName = dropCol[1] ?? dropCol[2] ?? "";
						tbl.columns = tbl.columns.filter((c) => c.name !== colName);
						if (isPrMig && colName) {
							tbl.droppedColumns.push(colName);
							tbl.updatedInPr = true;
						}
						continue;
					}

					const addConstraint = action.match(
						/^ADD\s+CONSTRAINT\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s+([\s\S]+)$/iu,
					);
					if (addConstraint) {
						tbl.constraints.push({
							name: addConstraint[1] ?? addConstraint[2] ?? "constraint",
							definition: (addConstraint[3] ?? "").replace(/\s+/gu, " ").trim(),
							addedInPr: isPrMig,
						});
						if (isPrMig) tbl.updatedInPr = true;
						continue;
					}

					if (isPrMig) tbl.updatedInPr = true;
					uninterpretedCount++;
				}
				continue;
			}

			const createIdx = stmt.match(
				/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s+ON\s+((?:"[^"]+"|\w+)(?:\.(?:"[^"]+"|\w+))?)\s+([\s\S]+)$/iu,
			);
			if (createIdx?.[4]) {
				const unique = !!createIdx[1];
				const idxName = createIdx[2] ?? createIdx[3] ?? "index";
				const tblName = unquoteIdent(createIdx[4]);
				const def = (createIdx[5] ?? "").replace(/\s+/gu, " ").trim();
				const tbl = tables.get(tblName);
				if (tbl) {
					tbl.indexes.push({
						name: idxName,
						unique,
						definition: def,
						addedInPr: isPrMig,
					});
					if (isPrMig) tbl.updatedInPr = true;
				}
				continue;
			}

			if (
				!/^(INSERT|UPDATE|DELETE|SELECT|SET|BEGIN|COMMIT|COMMENT)\b/iu.test(
					stmt,
				)
			) {
				uninterpretedCount++;
			}
		}
	}

	return {
		tables: [...tables.values()],
		droppedTables,
		uninterpretedCount,
	};
}
