import { createHash } from "node:crypto";
import type { ImagePreset, PdfPreset, Renditions } from "./index.ts";

export const maxSourceBytes = 24 * 1024 * 1024;
export const maxRenditionBytes = 32 * 1024 * 1024;

export async function boundedBytes(
	response: Pick<Response, "body" | "headers">,
	limit: number,
): Promise<Buffer> {
	if (
		!response.body ||
		Number(response.headers.get("content-length")) > limit
	) {
		void response.body?.cancel().catch(() => {});
		throw new Error("Rendition byte limit exceeded.");
	}
	const reader = response.body.getReader();
	try {
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return Buffer.concat(chunks, size);
			size += value.byteLength;
			if (size > limit) throw new Error("Rendition byte limit exceeded.");
			chunks.push(value);
		}
	} finally {
		// A proxied request body may belong to a tee. Cancellation need not wait for the other reader.
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

export type RenditionJob = {
	readonly sourceKey: string;
	readonly definition: Renditions;
	readonly preset: string;
	readonly custom?: Request;
};

export function renditionKey(job: RenditionJob, sourceVersion: string): string {
	const { definition, preset, sourceKey, custom } = job;
	const settings =
		definition.kind === "image"
			? normalizeImage(definition.presets[preset])
			: normalizePdf(definition.presets[preset]);
	const hash = createHash("sha256")
		.update(
			JSON.stringify([
				1,
				sourceVersion,
				definition.kind,
				settings,
				custom?.url,
			]),
		)
		.digest("hex");
	return `${sourceKey}/_telos/${preset}/${hash}.${"format" in settings ? settings.format : "png"}`;
}

function normalizeImage(preset: ImagePreset | undefined) {
	if (!preset) throw new Error("Unknown rendition preset.");
	return {
		width: preset.width,
		height: preset.height,
		fit: preset.fit ?? "inside",
		format: preset.format,
		quality: preset.quality ?? 80,
	} as const;
}

function normalizePdf(preset: PdfPreset | undefined) {
	if (!preset) throw new Error("Unknown rendition preset.");
	return {
		width: preset.width,
		height: preset.height ?? 4096,
		page: preset.page ?? 1,
	};
}

export function renditionContentType(key: string) {
	return `image/${key.slice(key.lastIndexOf(".") + 1)}`;
}

export async function renderRendition(job: RenditionJob, source: Buffer) {
	if (job.definition.kind === "image") {
		const preset = normalizeImage(job.definition.presets[job.preset]);
		const { default: sharp } = await import("sharp");
		const image = sharp(source, { limitInputPixels: 40_000_000 });
		const { format } = await image.metadata();
		if (!format || !["jpeg", "png", "webp", "gif", "heif"].includes(format))
			throw new Error("Unsupported source image format.");
		return image
			.autoOrient()
			.resize(preset.width, preset.height, { fit: preset.fit })
			.toFormat(preset.format, { quality: preset.quality })
			.timeout({ seconds: 12 })
			.toBuffer();
	}

	const preset = normalizePdf(job.definition.presets[job.preset]);
	if (!source.subarray(0, 1024).includes("%PDF-"))
		throw new Error("Invalid PDF source.");
	const { createIsomorphicCanvasFactory, getResolvedPDFJS } = await import(
		"unpdf"
	);
	const canvas = await import("@napi-rs/canvas");
	await createIsomorphicCanvasFactory(() => Promise.resolve(canvas));
	const createCanvas = (width: number, height: number) =>
		canvas.createCanvas(width, height);
	type Surface = {
		canvas: ReturnType<typeof createCanvas>;
		context: ReturnType<ReturnType<typeof createCanvas>["getContext"]>;
	};
	// Limit both the output surface and PDF.js scratch canvases.
	const checkCanvas = (width: number, height: number) => {
		if (
			width <= 0 ||
			height <= 0 ||
			!Number.isFinite(width * height) ||
			width * height > 4096 ** 2
		)
			throw new Error("PDF canvas limit exceeded.");
	};
	class BoundedCanvasFactory {
		create(width: number, height: number): Surface {
			checkCanvas(width, height);
			const surface = canvas.createCanvas(width, height);
			return { canvas: surface, context: surface.getContext("2d") };
		}
		reset(surface: Surface, width: number, height: number) {
			checkCanvas(width, height);
			surface.canvas.width = width;
			surface.canvas.height = height;
		}
		destroy(surface: Surface) {
			surface.canvas.width = 0;
			surface.canvas.height = 0;
		}
	}
	const factory = new BoundedCanvasFactory();
	const { getDocument } = await getResolvedPDFJS();
	const task = getDocument({
		data: new Uint8Array(source),
		CanvasFactory: BoundedCanvasFactory,
		maxImageSize: 16_000_000,
		canvasMaxAreaInBytes: 4096 ** 2 * 4,
		useWasm: false,
		verbosity: 0,
		useSystemFonts: true,
	});
	try {
		const pdf = await task.promise;
		const page = await pdf.getPage(preset.page);
		const original = page.getViewport({ scale: 1 });
		const viewport = page.getViewport({
			scale: Math.min(
				preset.width / original.width,
				preset.height / original.height,
			),
		});
		const surface = factory.create(
			Math.ceil(viewport.width),
			Math.ceil(viewport.height),
		);
		try {
			await page.render({
				canvas: surface.canvas as unknown as Parameters<
					typeof page.render
				>[0]["canvas"],
				viewport,
			}).promise;
			return surface.canvas.toBuffer("image/png");
		} finally {
			factory.destroy(surface);
		}
	} finally {
		await task.destroy();
	}
}

export type RenditionStorage = {
	version(key: string): Promise<string | undefined>;
	read(key: string, version: string): Promise<Response>;
	write(key: string, bytes: Buffer): Promise<void>;
	render?(job: RenditionJob, source: Buffer): Promise<Buffer>;
};

export async function ensureRendition(
	job: RenditionJob,
	storage: RenditionStorage,
) {
	const version = await storage.version(job.sourceKey);
	if (!version) return;
	const key = renditionKey(job, version);
	if (!(await storage.version(key))) {
		const response = job.custom
			? await fetch(job.custom, { signal: AbortSignal.timeout(15_000) })
			: await storage.read(job.sourceKey, version);
		if (
			!response.ok ||
			(job.custom &&
				response.headers
					.get("content-type")
					?.split(";")[0]
					?.trim()
					.toLowerCase() !== renditionContentType(key))
		) {
			await response.body?.cancel();
			return;
		}
		const bytes = await boundedBytes(
			response,
			job.custom ? maxRenditionBytes : maxSourceBytes,
		);
		const output = job.custom
			? bytes
			: await (storage.render ?? renderRendition)(job, bytes);
		if (!output.length || output.length > maxRenditionBytes)
			throw new Error("Invalid rendition size.");
		if ((await storage.version(job.sourceKey)) !== version) return;
		await storage.write(key, output);
		if (!(await storage.version(key))) return;
	}
	if ((await storage.version(job.sourceKey)) === version) return key;
}
