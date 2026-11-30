import { isKebabCase } from "telos/platform";
import { fail, type Outcome, ok } from "telos/support";

/** App and stage names: lowercase kebab-case, as `defineTelosConfig` requires of stages. */
export function validName(value: string): Outcome<string, "invalidName"> {
	return isKebabCase(value)
		? ok(value)
		: fail("invalidName", `"${value}" must be lowercase kebab-case`);
}

/** Secret names: PascalCase, as `secret()` requires. */
export function validSecretName(value: string): Outcome<string, "invalidName"> {
	return /^[A-Z][A-Za-z0-9]*$/u.test(value)
		? ok(value)
		: fail("invalidName", `"${value}" must be PascalCase`);
}
