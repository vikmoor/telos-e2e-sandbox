import type { FileContentType } from "./types.ts";

export async function matchesContentType(bytes: Buffer, type: FileContentType) {
	if (type === "application/pdf") {
		if (
			!bytes
				.subarray(0, 8)
				.toString()
				.match(/^%PDF-[12]\.\d/u) ||
			!bytes
				.subarray(-1024)
				.toString()
				.match(/%%EOF\s*$/u)
		)
			return false;
		const { getResolvedPDFJS } = await import("unpdf");
		const { getDocument } = await getResolvedPDFJS();
		try {
			const task = getDocument({
				data: new Uint8Array(bytes),
				stopAtErrors: true,
				useWasm: false,
				verbosity: 0,
			});
			try {
				const pdf = await task.promise;
				return pdf.numPages > 0 && Boolean(await pdf.getPage(1));
			} finally {
				await task.destroy();
			}
		} catch {
			return false;
		}
	}
	const { default: sharp } = await import("sharp");
	try {
		const image = sharp(bytes, {
			animated: true,
			failOn: "warning",
			limitInputPixels: 40_000_000,
		});
		const { format, width, height } = await image.metadata();
		if (
			type !== `image/${format}` ||
			!width ||
			!height ||
			width * height > 40_000_000
		)
			return false;
		// Decode the pixels as well as parsing the header to reject corrupt or truncated images.
		await image.timeout({ seconds: 12 }).stats();
		return true;
	} catch {
		return false;
	}
}
