import { createCanvas } from "@napi-rs/canvas";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { imageRenditions, pdfPreviews, renditionUrl } from "./index.ts";
import { ensureRendition, renderRendition, renditionKey } from "./render.ts";

function pdfFixture() {
	const stream = "1 0 0 rg 10 20 80 100 re f\n";
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 150] /Contents 4 0 R >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = pdf.length;
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xref = pdf.length;
	pdf += "xref\n0 5\n0000000000 65535 f \n";
	for (const offset of offsets)
		pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
	pdf += `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(pdf);
}

const image = {
	sourceKey: "media/org/file",
	definition: imageRenditions({
		presets: { card: { width: 12, format: "webp" } },
	}),
	preset: "card",
};

it("builds preset-aware URLs and versions rendition keys by normalized settings and source", () => {
	expect(
		renditionUrl(
			{ pattern: "/images/*", renditions: image.definition },
			"card",
			{ orgId: "org", binaryId: "file" },
		),
	).toBe("/images/card/org/file/file.webp");
	const normalized = {
		...image,
		definition: imageRenditions({
			presets: {
				card: { format: "webp", width: 12, quality: 80, fit: "inside" },
			},
		}),
	};
	const changed = {
		...image,
		definition: imageRenditions({
			presets: { card: { width: 8, format: "webp" } },
		}),
	};
	expect(renditionKey(image, "a")).toEqual(renditionKey(normalized, "a"));
	expect(renditionKey(image, "a")).not.toEqual(renditionKey(changed, "a"));
	expect(renditionKey(image, "a")).not.toEqual(renditionKey(image, "b"));
});

it("generates WebP and renders PDF pixels repeatedly in a warm worker", async () => {
	const source = createCanvas(24, 12).toBuffer("image/png");
	const bytes = await renderRendition(image, source);
	expect(await sharp(bytes).metadata()).toMatchObject({
		format: "webp",
		width: 12,
		height: 6,
	});
	const doc = {
		sourceKey: "media/org/document",
		definition: pdfPreviews({ presets: { card: { width: 80, height: 90 } } }),
		preset: "card",
	};
	for (const result of await Promise.all([
		renderRendition(doc, pdfFixture()),
		renderRendition(doc, pdfFixture()),
	])) {
		const rendered = await sharp(result)
			.raw()
			.toBuffer({ resolveWithObject: true });
		expect(rendered.info).toMatchObject({ width: 60, height: 90 });
		const center = (45 * 60 + 30) * rendered.info.channels;
		expect([...rendered.data.subarray(center, center + 3)]).toEqual([
			255, 0, 0,
		]);
	}
});

it("bounds source bytes before decoding and declines to publish if the source loses visibility", async () => {
	let publicSource = true;
	const writes: string[] = [];
	const storage = {
		version: async (key: string) =>
			key === image.sourceKey && publicSource ? "v1" : undefined,
		read: async () => {
			publicSource = false;
			return new Response(
				Uint8Array.from(createCanvas(24, 12).toBuffer("image/png")),
			);
		},
		write: async (key: string) => {
			writes.push(key);
		},
	};
	expect(await ensureRendition(image, storage)).toBeUndefined();
	expect(writes).toEqual([]);
	publicSource = true;
	await expect(
		ensureRendition(image, {
			...storage,
			read: async () =>
				new Response("unread", {
					headers: { "content-length": String(25 * 1024 * 1024) },
				}),
		}),
	).rejects.toThrow("byte limit");
});

it("persists output from a custom generator and reuses it on a cache hit", async () => {
	const custom = new Request(
		"https://transform.example/v2/media/org/file/card.webp",
	);
	const job = { ...image, custom };
	const key = renditionKey(job, "source-version");
	const output = await sharp(createCanvas(12, 6).toBuffer("image/png"))
		.webp()
		.toBuffer();
	let stored: Buffer | undefined;
	const fetch = vi.fn(
		async () =>
			new Response(Uint8Array.from(output), {
				headers: { "content-type": "image/webp" },
			}),
	);
	vi.stubGlobal("fetch", fetch);
	try {
		const storage = {
			version: async (candidate: string) => {
				if (candidate === job.sourceKey) return "source-version";
				return candidate === key && stored ? "rendition-version" : undefined;
			},
			read: vi.fn(async () => new Response(null, { status: 500 })),
			write: async (candidate: string, bytes: Buffer) => {
				expect(candidate).toBe(key);
				stored = bytes;
			},
		};
		expect(await ensureRendition(job, storage)).toBe(key);
		expect(await ensureRendition(job, storage)).toBe(key);
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			custom,
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(storage.read).not.toHaveBeenCalled();
		expect(stored).toEqual(output);
	} finally {
		vi.unstubAllGlobals();
	}
});
