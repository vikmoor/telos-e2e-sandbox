import {
	boundedBytes,
	maxSourceBytes,
	type RenditionJob,
	renderRendition,
} from "telos/internal/renditions";

const job = JSON.parse(process.argv[2] ?? "") as RenditionJob;
const input = await boundedBytes(
	new Response(Bun.stdin.stream()),
	maxSourceBytes,
);
const output = await renderRendition(job, input);
await Bun.write(Bun.stdout, output);
