import { useState } from "react";
import { Pill } from "../../ui.tsx";
import {
	computeInlineTokens,
	computeListDiff,
	computeUnifiedDiff,
	type DiffChange,
	type NumberedDiffLine,
} from "./diff-utils.ts";

/**
 * Renders a review-grade diff for one `ModelChange`:
 * - `format === "list"` → structured `+ added` / `− removed` pills
 * - `format === "code"` → numbered LCS unified diff with intra-line token highlights & clickable context expanders
 * - `format === "text"` → side-by-side before/after text
 * Never displays raw internal hashes.
 */
export function ChangeDiffBlock({
	change,
	collapsibleThreshold = 40,
	defaultCollapsed = false,
}: {
	readonly change: DiffChange;
	readonly collapsibleThreshold?: number;
	readonly defaultCollapsed?: boolean;
}) {
	const [expandedSkips, setExpandedSkips] = useState<ReadonlySet<string>>(
		() => new Set(),
	);

	if (change.before === undefined && change.after === undefined) return null;

	if (change.format === "list") {
		const { added, removed, unchanged } = computeListDiff(
			change.before,
			change.after,
		);
		if (added.length === 0 && removed.length === 0) return null;
		return (
			<div className="domain-row" style={{ marginTop: "0.15rem" }}>
				{removed.map((item) => (
					<Pill key={`-${item}`} tone="bad">
						− {item}
					</Pill>
				))}
				{added.map((item) => (
					<Pill key={`+${item}`} tone="ok">
						+ {item}
					</Pill>
				))}
				{unchanged.length > 0 && unchanged.length <= 4 && (
					<span className="small muted">
						(unchanged: {unchanged.join(", ")})
					</span>
				)}
			</div>
		);
	}

	if (change.format === "text") {
		const content = (
			<div className="diff-box">
				{change.before !== undefined && (
					<pre className="diff-side before">
						<span className="diff-label">Before</span>
						{change.before}
					</pre>
				)}
				{change.after !== undefined && (
					<pre className="diff-side after">
						<span className="diff-label">After</span>
						{change.after}
					</pre>
				)}
			</div>
		);
		if (defaultCollapsed) {
			return (
				<details className="diff-details">
					<summary>
						{change.risk === "docs"
							? "Show documentation diff"
							: "Show text diff"}
					</summary>
					{content}
				</details>
			);
		}
		return content;
	}

	const { lines, added, removed } = computeUnifiedDiff(
		change.before,
		change.after,
		2,
		change.line ?? 1,
	);
	if (lines.length === 0) return null;

	// Flatten any expanded skip blocks so paired removed/added lines can get inline token highlighting.
	const rendered: (
		| NumberedDiffLine
		| { readonly kind: "skip"; readonly id: string; readonly skipped: number }
	)[] = [];
	for (const line of lines) {
		if (line.kind === "skip") {
			if (expandedSkips.has(line.id)) {
				rendered.push(...line.hidden);
			} else {
				rendered.push({
					kind: "skip",
					id: line.id,
					skipped: line.skipped,
				});
			}
		} else {
			rendered.push(line);
		}
	}

	// Precompute inline token diffs for 1-to-1 paired removed/added blocks.
	const inlineByIdx = new Map<
		number,
		readonly { readonly text: string; readonly changed: boolean }[]
	>();
	for (let i = 0; i < rendered.length; i++) {
		const cur = rendered[i];
		if (!cur || cur.kind !== "removed") continue;
		let rEnd = i;
		while (rendered[rEnd]?.kind === "removed") rEnd++;
		let aEnd = rEnd;
		while (rendered[aEnd]?.kind === "added") aEnd++;
		const rCount = rEnd - i;
		const aCount = aEnd - rEnd;
		if (rCount > 0 && rCount === aCount) {
			for (let k = 0; k < rCount; k++) {
				const remLine = rendered[i + k];
				const addLine = rendered[rEnd + k];
				if (
					remLine &&
					addLine &&
					remLine.kind === "removed" &&
					addLine.kind === "added"
				) {
					const tok = computeInlineTokens(remLine.text, addLine.text);
					inlineByIdx.set(i + k, tok.before);
					inlineByIdx.set(rEnd + k, tok.after);
				}
			}
		}
		i = Math.max(i, aEnd - 1);
	}

	const diffNode = (
		<div className="udiff" role="region" aria-label="Code diff">
			{rendered.map((line, i) => {
				if (line.kind === "skip") {
					return (
						<button
							key={line.id}
							type="button"
							className="udiff-skip-btn"
							onClick={() =>
								setExpandedSkips((prev) => new Set([...prev, line.id]))
							}
						>
							⋯ Show {line.skipped} unchanged line
							{line.skipped === 1 ? "" : "s"} ⋯
						</button>
					);
				}
				const sign =
					line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " ";
				const tokens = inlineByIdx.get(i);
				return (
					<div key={`${line.kind}-${i}`} className={`udiff-line ${line.kind}`}>
						<span className="udiff-ln">{line.oldLine ?? ""}</span>
						<span className="udiff-ln">{line.newLine ?? ""}</span>
						<span className="udiff-sign">{sign}</span>
						<span className="udiff-code">
							{tokens
								? tokens.map((seg, si) =>
										seg.changed ? (
											<mark
												key={`${i}-${si}`}
												className={`udiff-mark ${line.kind === "removed" ? "del" : "ins"}`}
											>
												{seg.text}
											</mark>
										) : (
											<span key={`${i}-${si}`}>{seg.text}</span>
										),
									)
								: line.text || " "}
						</span>
					</div>
				);
			})}
		</div>
	);

	if (defaultCollapsed || lines.length > collapsibleThreshold) {
		return (
			<details className="diff-details">
				<summary>
					View code diff (+{added} / −{removed} line
					{added + removed === 1 ? "" : "s"})
				</summary>
				{diffNode}
			</details>
		);
	}

	return diffNode;
}
