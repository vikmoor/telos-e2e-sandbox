/** Minimal flag parsing: `--name value` and `--name=value`; the rest are positionals. */
export function parseArgs(args: readonly string[]): {
	readonly flags: Readonly<Record<string, string>>;
	readonly positionals: readonly string[];
} {
	const flags: Record<string, string> = {};
	const positionals: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (!arg.startsWith("--")) {
			positionals.push(arg);
			continue;
		}
		const equals = arg.indexOf("=");
		if (equals !== -1) {
			flags[arg.slice(2, equals)] = arg.slice(equals + 1);
			continue;
		}
		const next = args[index + 1];
		if (next !== undefined && !next.startsWith("--")) {
			flags[arg.slice(2)] = next;
			index++;
		} else {
			flags[arg.slice(2)] = "true";
		}
	}
	// Environment is the word; stage is what the code calls it. Both flags name the same thing.
	if (flags.stage === undefined) {
		const env = flags.env ?? flags.environment;
		if (env !== undefined) flags.stage = env;
	}
	return { flags, positionals };
}
