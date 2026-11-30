import { useEffect, useState } from "react";
import { registry } from "~telos/browser";
import { Field, useLoad } from "../ui.tsx";

/**
 * Which repository and directory a project's code lives in, chosen from
 * what the GitHub App can see. Nothing is loaded until `enabled`. The
 * first repository is chosen when none is; the directory is kept while it
 * is one of those found (or none was found), and otherwise becomes the
 * first found.
 */
export function useRepositoryChoice(enabled: boolean) {
	const [repository, setRepository] = useState("");
	const [directory, setDirectory] = useState(".");
	const [repositories] = useLoad(
		() =>
			enabled
				? registry.githubRepositories()
				: Promise.resolve({ repositories: [] }),
		[enabled],
	);
	const [owner, repo] = repository.split("/");
	const [directories] = useLoad(
		() =>
			enabled && owner && repo
				? registry.githubDirectories({ owner, name: repo })
				: Promise.resolve({ branch: "", directories: [] }),
		[enabled, owner, repo],
	);
	useEffect(() => {
		if (
			repositories.state === "ready" &&
			!repository &&
			repositories.value.repositories[0]
		)
			setRepository(repositories.value.repositories[0].fullName);
	}, [repositories, repository]);
	useEffect(() => {
		if (
			directories.state === "ready" &&
			directories.value.directories.length > 0 &&
			!directories.value.directories.includes(directory)
		)
			setDirectory(directories.value.directories[0] ?? ".");
	}, [directories, directory]);
	return {
		repository,
		setRepository,
		directory,
		setDirectory,
		owner,
		repo,
		repositories,
		found: directories.state === "ready" ? directories.value.directories : [],
	};
}

/** The Repository and Directory fields of a `useRepositoryChoice`: selects when GitHub answered, free text otherwise. */
export function RepositoryFields({
	choice,
	disabled,
	directoryRequired,
}: {
	readonly choice: ReturnType<typeof useRepositoryChoice>;
	/** Lock the selects, once the choice has been used. */
	readonly disabled?: boolean;
	/** Whether a directory typed by hand must be filled in before its form submits. */
	readonly directoryRequired?: boolean;
}) {
	const { repositories, found } = choice;
	return (
		<>
			<Field label="Repository" help="Where the GitHub App is installed">
				{repositories.state === "ready" ? (
					<select
						disabled={disabled}
						className="input"
						value={choice.repository}
						onChange={(e) => choice.setRepository(e.target.value)}
					>
						{repositories.value.repositories.map((r) => (
							<option key={r.fullName} value={r.fullName}>
								{r.fullName}
							</option>
						))}
					</select>
				) : (
					<input
						className="input"
						value={choice.repository}
						onChange={(e) => choice.setRepository(e.target.value)}
						placeholder="owner/name"
					/>
				)}
			</Field>
			<Field
				label="Directory"
				help={
					found.length
						? `telos.app.ts found in ${found.length} place${found.length === 1 ? "" : "s"}`
						: "No telos.app.ts found on the default branch; type the directory"
				}
			>
				{found.length ? (
					<select
						disabled={disabled}
						className="input"
						value={choice.directory}
						onChange={(e) => choice.setDirectory(e.target.value)}
					>
						{found.map((d) => (
							<option key={d} value={d}>
								{d}
							</option>
						))}
					</select>
				) : (
					<input
						className="input"
						value={choice.directory}
						onChange={(e) => choice.setDirectory(e.target.value)}
						required={directoryRequired}
					/>
				)}
			</Field>
		</>
	);
}
