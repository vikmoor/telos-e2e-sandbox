import type { ReactNode } from "react";
import { Button, Pill } from "../ui.tsx";
import { ProviderIcon } from "./ProviderIcon.tsx";

/** One row of the connections list: provider icon, identity lines, status pill, and one button. */
export function ConnectionRow({
	kind,
	status,
	action,
	children,
}: {
	readonly kind: string;
	readonly status?:
		| { readonly tone: "ok" | "warn" | "bad"; readonly label: string }
		| undefined;
	readonly action?:
		| {
				readonly label: string;
				readonly text: string;
				readonly onClick: () => void;
		  }
		| undefined;
	readonly children: ReactNode;
}) {
	return (
		<div className="integration-row">
			<ProviderIcon kind={kind} />
			<div className="integration-identity">{children}</div>
			{status && <Pill tone={status.tone}>{status.label}</Pill>}
			{action && (
				<Button aria-label={action.label} onClick={action.onClick}>
					{action.text}
				</Button>
			)}
		</div>
	);
}
