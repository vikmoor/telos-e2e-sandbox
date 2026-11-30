import { useMemo, useState } from "react";
import { registry } from "~telos/browser";
import { Pill, Show, useLoad } from "../../ui.tsx";
import { parseDatabaseSchema } from "./schemaFromMigrations.ts";

/**
 * Displays a database's shape (tables, columns, constraints, indexes) and migration
 * history derived from the recorded domain model's migration SQL, highlighting any
 * tables, columns, or migrations introduced by a PR when `compareTo` is set.
 */
export function DatabaseSchemaPanel({
	project,
	databaseName,
	fingerprint,
	compareTo,
	appliedMigrations,
}: {
	readonly project: string;
	readonly databaseName: string;
	readonly fingerprint: string | undefined;
	readonly compareTo?: string | undefined;
	readonly appliedMigrations?: readonly string[] | undefined;
}) {
	const [loaded] = useLoad(
		() =>
			fingerprint
				? registry.getDomainModel({
						project,
						fingerprint,
						...(compareTo ? { compareTo } : {}),
					})
				: Promise.resolve({ model: null, diff: null }),
		[project, fingerprint, compareTo],
	);
	const [toggledMigs, setToggledMigs] = useState<ReadonlySet<string>>(
		() => new Set(),
	);

	const toggleMig = (name: string) => {
		setToggledMigs((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	};

	const appliedSet = useMemo(
		() => new Set(appliedMigrations ?? []),
		[appliedMigrations],
	);

	if (!fingerprint) {
		return (
			<p className="small muted">
				No build catalog recorded yet — schema will appear after the first build.
			</p>
		);
	}

	return (
		<Show of={loaded} skeleton={2}>
			{({ model, diff }) => {
				const dbItem = (model?.infrastructure ?? []).find(
					(i) => i.kind === "database" && i.name === databaseName,
				);
				if (!dbItem) {
					return (
						<p className="small muted">
							No schema metadata recorded for <code>{databaseName}</code> in
							this build.
						</p>
					);
				}

				const sources = dbItem.migrationSources ?? [];
				const migNames =
					sources.length > 0
						? sources.map((s) => s.name)
						: (dbItem.migrations ?? []);

				// Detect migrations added in this PR from the semantic diff.
				const prMigNames = new Set<string>();
				for (const c of diff?.changes ?? []) {
					if (c.target !== `database:${databaseName}`) continue;
					if (c.kind === "added") {
						for (const n of migNames) prMigNames.add(n);
					} else if (c.field === "migrations") {
						for (const m of (c.after ?? "").matchAll(/^--\s+([^\s]+\.sql)/gmu)) {
							if (m[1]) prMigNames.add(m[1]);
						}
						for (const m of c.summary.matchAll(/([0-9]+_[A-Za-z0-9_.-]+\.sql)/gu)) {
							if (m[1]) prMigNames.add(m[1]);
						}
					}
				}

				const parsed = parseDatabaseSchema(sources, prMigNames);

				return (
					<div className="schema-panel">
						<section className="resource-panel-section">
							<div className="canvas-line">
								<h4>
									Tables{" "}
									<span className="muted">({parsed.tables.length})</span>
								</h4>
								{dbItem.module && (
									<span className="small muted mono">
										module: {dbItem.module}
									</span>
								)}
							</div>
							{parsed.tables.length === 0 ? (
								<p className="small muted">
									No tables parsed from migrations yet.
								</p>
							) : (
								<div className="schema-tables">
									{parsed.tables.map((tbl) => (
										<div
											key={tbl.name}
											className={`schema-table-card${tbl.addedInPr ? " pr-added" : tbl.updatedInPr ? " pr-updated" : ""}`}
										>
											<div className="schema-table-head">
												<span className="mono">
													<strong>{tbl.name}</strong>
												</span>
												<div className="domain-row">
													{tbl.addedInPr && <Pill tone="ok">New</Pill>}
													{!tbl.addedInPr && tbl.updatedInPr && (
														<Pill tone="warn">Updated</Pill>
													)}
													<span className="small muted">
														{tbl.columns.length} col
														{tbl.columns.length === 1 ? "" : "s"}
													</span>
												</div>
											</div>
											<div className="schema-cols">
												{tbl.columns.map((col) => (
													<div
														key={col.name}
														className={`schema-col-row${col.addedInPr && !tbl.addedInPr ? " added" : ""}`}
													>
														<span className="mono small">
															{col.addedInPr && !tbl.addedInPr && (
																<span className="ok">+ </span>
															)}
															<strong>{col.name}</strong>
														</span>
														<span className="mono small muted">
															{col.type}
															{col.primaryKey ? " · PK" : ""}
															{!col.primaryKey && !col.nullable
																? " · NOT NULL"
																: ""}
															{col.defaultValue
																? ` · default ${col.defaultValue}`
																: ""}
														</span>
													</div>
												))}
												{tbl.droppedColumns.map((colName) => (
													<div
														key={`drop:${colName}`}
														className="schema-col-row dropped"
													>
														<span className="mono small bad">
															− <strong>{colName}</strong>
														</span>
														<span className="small bad">dropped in PR</span>
													</div>
												))}
											</div>
											{(tbl.indexes.length > 0 || tbl.constraints.length > 0) && (
												<div className="schema-meta">
													{tbl.indexes.map((idx) => (
														<div
															key={idx.name}
															className={`small mono${idx.addedInPr && !tbl.addedInPr ? " ok" : " muted"}`}
														>
															{idx.addedInPr && !tbl.addedInPr ? "+ " : ""}
															{idx.unique ? "UNIQUE INDEX" : "INDEX"} {idx.name}
														</div>
													))}
													{tbl.constraints.map((con) => (
														<div
															key={`${con.name}:${con.definition}`}
															className={`small mono${con.addedInPr && !tbl.addedInPr ? " ok" : " muted"}`}
														>
															{con.addedInPr && !tbl.addedInPr ? "+ " : ""}
															{con.definition}
														</div>
													))}
												</div>
											)}
										</div>
									))}
								</div>
							)}
							{parsed.droppedTables.length > 0 && (
								<div className="schema-tables" style={{ marginTop: "0.4rem" }}>
									{parsed.droppedTables.map((name) => (
										<div key={`drop:${name}`} className="schema-table-card">
											<div className="schema-table-head">
												<span className="mono bad">
													− <strong>{name}</strong>
												</span>
												<Pill tone="bad">Dropped in PR</Pill>
											</div>
										</div>
									))}
								</div>
							)}
							{parsed.uninterpretedCount > 0 && (
								<p className="small muted" style={{ marginTop: "0.35rem" }}>
									{parsed.uninterpretedCount} SQL statement
									{parsed.uninterpretedCount === 1 ? "" : "s"} not interpreted
									into the table view — inspect the migration SQL below.
								</p>
							)}
						</section>

						<section className="resource-panel-section">
							<h4>
								Migrations <span className="muted">({migNames.length})</span>
							</h4>
							{migNames.length === 0 ? (
								<p className="small muted">No migrations declared yet.</p>
							) : (
								<div className="schema-migs">
									{migNames.map((name) => {
										const src = sources.find((s) => s.name === name);
										const isNew = prMigNames.has(name);
										const hasAppliedList = appliedMigrations !== undefined;
										const isApplied = appliedSet.has(name);
										const isOpen = isNew
											? !toggledMigs.has(name)
											: toggledMigs.has(name);
										return (
											<div key={name} className="schema-mig-card">
												<button
													type="button"
													className="schema-mig-btn"
													onClick={() => toggleMig(name)}
												>
													<span className="mono small">
														<strong>{name}</strong>
													</span>
													<div className="domain-row">
														{isNew && <Pill tone="accent">New in PR</Pill>}
														{hasAppliedList && (
															<Pill tone={isApplied ? "ok" : "warn"}>
																{isApplied ? "Applied" : "Pending"}
															</Pill>
														)}
														{src && (
															<span className="small muted">
																{isOpen ? "▴" : "▾"}
															</span>
														)}
													</div>
												</button>
												{src && isOpen && (
													<pre className="schema-mig-sql">{src.sql}</pre>
												)}
											</div>
										);
									})}
								</div>
							)}
						</section>
					</div>
				);
			}}
		</Show>
	);
}
