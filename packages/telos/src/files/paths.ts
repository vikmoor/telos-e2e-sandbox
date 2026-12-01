export const endpoint = "/_telos/files";
export const idPattern = /^(?:[a-f0-9]{32}|[a-f0-9]{64})$/u;

export function apiPath(prefix = "/api") {
	if (prefix && !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/u.test(prefix))
		throw new Error("Invalid file API prefix.");
	return prefix + endpoint;
}
