import { href } from "../../router.ts";
import { Card, Empty } from "../../ui.tsx";

/** What a page says in a project that holds resources only, where there is no application to show. */
export function NeedsRepository({
	project,
	environment,
	what,
}: {
	readonly project: string;
	readonly environment?: string;
	readonly what: string;
}) {
	return (
		<Card>
			<Empty title="This project has no repository yet">
				{what} {what.endsWith("s") ? "need" : "needs"} an application, and an
				application comes from a repository. Until one is connected, this
				project only holds resources.
			</Empty>
			<p style={{ textAlign: "center", paddingBottom: "1.5rem" }}>
				<span className="inline">
					<a className="btn primary" href={href.project(project, "settings")}>
						Connect a repository
					</a>
					{environment && (
						<a
							className="btn"
							href={href.environment(project, environment)}
						>
							Open its databases
						</a>
					)}
				</span>
			</p>
		</Card>
	);
}
