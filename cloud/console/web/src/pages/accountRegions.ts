/** The commercial regions, with the names people know them by. */
export const REGIONS: readonly (readonly [string, string])[] = [
	["us-east-1", "US East (N. Virginia)"],
	["us-east-2", "US East (Ohio)"],
	["us-west-1", "US West (N. California)"],
	["us-west-2", "US West (Oregon)"],
	["ca-central-1", "Canada (Central)"],
	["sa-east-1", "South America (São Paulo)"],
	["eu-west-1", "Europe (Ireland)"],
	["eu-west-2", "Europe (London)"],
	["eu-west-3", "Europe (Paris)"],
	["eu-central-1", "Europe (Frankfurt)"],
	["eu-central-2", "Europe (Zurich)"],
	["eu-north-1", "Europe (Stockholm)"],
	["eu-south-1", "Europe (Milan)"],
	["eu-south-2", "Europe (Spain)"],
	["ap-south-1", "Asia Pacific (Mumbai)"],
	["ap-southeast-1", "Asia Pacific (Singapore)"],
	["ap-southeast-2", "Asia Pacific (Sydney)"],
	["ap-southeast-3", "Asia Pacific (Jakarta)"],
	["ap-northeast-1", "Asia Pacific (Tokyo)"],
	["ap-northeast-2", "Asia Pacific (Seoul)"],
	["ap-northeast-3", "Asia Pacific (Osaka)"],
	["ap-east-1", "Asia Pacific (Hong Kong)"],
	["me-south-1", "Middle East (Bahrain)"],
	["me-central-1", "Middle East (UAE)"],
	["af-south-1", "Africa (Cape Town)"],
	["il-central-1", "Israel (Tel Aviv)"],
];

export const regionName = (id: string) =>
	REGIONS.find(([key]) => key === id)?.[1] ?? id;

/** The regions Neon offers on AWS, as Neon names them. */
export const NEON_REGIONS: readonly (readonly [string, string])[] = [
	"us-east-1",
	"us-east-2",
	"us-west-2",
	"eu-central-1",
	"eu-west-2",
	"ap-southeast-1",
	"ap-southeast-2",
	"sa-east-1",
].map((id) => [`aws-${id}`, regionName(id)] as const);

/** A region's familiar name, whichever product it belongs to. */
export const anyRegionName = (id: string) =>
	regionName(id.replace(/^aws-/u, ""));

/**
 * A region in as few words as a card has room for: the place in its name
 * ("Ohio", "N. Virginia", "Frankfurt"), or its id when it has no such name.
 * The whole name goes where there is room (a title, the drawer).
 */
export const shortRegionName = (id: string) => {
	const name = anyRegionName(id);
	return /\(([^)]+)\)$/u.exec(name)?.[1] ?? name;
};
