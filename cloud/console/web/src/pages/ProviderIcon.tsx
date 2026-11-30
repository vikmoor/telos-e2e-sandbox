import githubLogo from "../assets/providers/github.svg?inline";
import awsLogo from "../assets/providers/aws.svg?inline";
import cloudflareLogo from "../assets/providers/cloudflare.svg?inline";
import neonLogo from "../assets/providers/neon.svg?inline";
import resendLogo from "../assets/providers/resend.svg?inline";

const marks: Readonly<Record<string, string>> = {
	aws: awsLogo,
	github: githubLogo,
	cloudflare: cloudflareLogo,
	neon: neonLogo,
	resend: resendLogo,
};

/** Decorative: the adjacent provider name supplies the accessible label. */
export function ProviderIcon({ kind }: { readonly kind: string }) {
	const source = marks[kind];
	return (
		<span className={`provider-icon provider-${source ? kind : "custom"}`} aria-hidden="true">
			{source ? (
				<img src={source} width={28} height={28} alt="" draggable={false} />
			) : (
				<svg
					width="22"
					height="22"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.7"
					strokeLinecap="round"
					strokeLinejoin="round"
					focusable="false"
				>
					<circle cx="15.5" cy="8.5" r="4.5" />
					<path d="m12.3 11.7-9.3 9.3H7v-3h3v-3l2.3-2.3" />
				</svg>
			)}
		</span>
	);
}
