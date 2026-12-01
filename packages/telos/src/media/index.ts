export type ImagePreset = {
	readonly width: number;
	readonly height?: number;
	readonly fit?: "cover" | "contain" | "inside" | "fill";
	readonly format: "webp" | "avif" | "jpeg" | "png";
	readonly quality?: number;
};

export type PdfPreset = {
	readonly width: number;
	readonly height?: number;
	readonly page?: number;
};

export type Renditions =
	| {
			readonly kind: "image";
			readonly presets: Readonly<Record<string, ImagePreset>>;
	  }
	| {
			readonly kind: "pdf";
			readonly presets: Readonly<Record<string, PdfPreset>>;
	  };

type Source = { readonly orgId: string; readonly binaryId: string };

export const mediaSegment = /^[A-Za-z0-9_-]{1,128}$/u;

export function imageRenditions<
	const Presets extends Readonly<Record<string, ImagePreset>>,
>(options: { readonly presets: Presets }) {
	const renditions = { kind: "image", presets: options.presets } as const;
	validateRenditions(renditions);
	return renditions;
}

export function pdfPreviews<
	const Presets extends Readonly<Record<string, PdfPreset>>,
>(options: { readonly presets: Presets }) {
	const renditions = { kind: "pdf", presets: options.presets } as const;
	validateRenditions(renditions);
	return renditions;
}

export function renditionFormat(renditions: Renditions, name: string) {
	return renditions.kind === "image" ? renditions.presets[name]?.format : "png";
}

export function renditionUrl<const Definition extends Renditions>(
	route: { readonly pattern: string; readonly renditions: Definition },
	preset: NoInfer<Extract<keyof Definition["presets"], string>>,
	{ orgId, binaryId }: Source,
): string {
	const format = renditionFormat(route.renditions, preset);
	if (
		!Object.hasOwn(route.renditions.presets, preset) ||
		!format ||
		!route.pattern.endsWith("/*") ||
		![orgId, binaryId].every((part) => mediaSegment.test(part))
	)
		throw new Error("Invalid rendition URL.");
	return `${route.pattern.slice(0, -1)}${preset}/${orgId}/${binaryId}/${binaryId}.${format}`;
}

function integer(value: number, max: number) {
	return Number.isInteger(value) && value > 0 && value <= max;
}

export function validateRenditions(renditions: Renditions) {
	const names = Object.keys(renditions.presets);
	if (
		!["pdf", "image"].includes(renditions.kind) ||
		!names.length ||
		names.some((name) => name === "custom" || !mediaSegment.test(name))
	)
		throw new Error("Invalid rendition preset names.");
	for (const name of names) {
		const preset = renditions.presets[name];
		const image =
			renditions.kind === "image" ? (preset as ImagePreset) : undefined;
		const pdf = renditions.kind === "pdf" ? (preset as PdfPreset) : undefined;
		if (
			!preset ||
			!integer(preset.width, 4096) ||
			(preset.height !== undefined && !integer(preset.height, 4096)) ||
			(pdf?.page !== undefined && !integer(pdf.page, 1000)) ||
			(image &&
				(!["avif", "webp", "jpeg", "png"].includes(image.format) ||
					(image.fit !== undefined &&
						!["cover", "contain", "inside", "fill"].includes(image.fit)) ||
					(image.quality !== undefined && !integer(image.quality, 100))))
		)
			throw new Error(`Invalid rendition preset "${name}".`);
	}
}
