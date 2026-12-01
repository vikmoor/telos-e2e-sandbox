// CloudFront rejects changes to its read-only headers, including removal.
const storageHeaders = new Set([
	"accept-encoding", "cdn-loop", "content-length", "if-match", "if-modified-since",
	"if-none-match", "if-range", "if-unmodified-since", "range", "transfer-encoding", "via",
]);

// Runs on an uncached CloudFront origin request. S3 credentials never reach the viewer.
exports.byteDelivery = (routes) => async (event) => {
	const request = event.Records[0].cf.request;
	if (!["GET", "HEAD"].includes(request.method)) return request;
	const route = routes.find(({ pattern }) =>
		pattern.endsWith("/*")
			? request.uri.startsWith(pattern.slice(0, -1))
			: request.uri === pattern,
	);
	if (!route || !["assets", "media", "files"].includes(route.origin)) return request;

	const { domainName, customHeaders } = request.origin.custom;
	const result = await fetch(
		`https://${domainName}${request.uri}`,
		{
			method: request.method,
			headers: {
				"x-telos-origin": customHeaders["x-telos-origin"][0].value,
				"x-telos-host": request.headers["x-telos-host"][0].value,
				"x-telos-object-probe": "1",
			},
			redirect: "error",
			signal: AbortSignal.timeout(25_000),
		},
	);
	await result.body?.cancel();
	if (result.status === 202) {
		request.headers["x-telos-legacy-transform"] = [{ value: "1" }];
		return request;
	}
	if (result.status !== 204) {
		const status = [400, 403, 404, 405].includes(result.status) ? result.status : 502;
		return {
			status: String(status),
			headers: { "cache-control": [{ value: "private, no-store" }] },
		};
	}
	const object = new URL(result.headers.get("x-telos-object"));
	if (object.protocol !== "https:" || !object.searchParams.has("X-Amz-Signature")) {
		throw new Error("Invalid storage authorization response.");
	}
	request.origin.custom = {
		domainName: object.hostname,
		port: 443,
		protocol: "https",
		path: "",
		sslProtocols: ["TLSv1.2"],
		readTimeout: 30,
		keepaliveTimeout: 5,
		customHeaders: {},
	};
	request.uri = object.pathname;
	request.querystring = object.search.slice(1);
	for (const key of Object.keys(request.headers)) {
		if (!storageHeaders.has(key) || (key === "range" && request.method !== "GET")) {
			delete request.headers[key];
		}
	}
	request.headers.host = [{ value: object.hostname }];
	return request;
};
