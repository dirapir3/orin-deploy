/**
 * HEIC/HEIF photos (what iPhones take) are turned into JPEG on upload: browsers other than Safari, the
 * model and the design tools cannot read HEIC. The converter (libheif in WebAssembly) is loaded only
 * when a HEIC arrives, and very large ones are left as files so a free server's memory is not exhausted.
 */
const MAX_HEIC_BYTES = 15_000_000;

function isHeic(name: string, mime: string, data: Buffer): boolean {
  if (/\.(heic|heif)$/i.test(name) || /image\/hei[cf]/i.test(mime)) return true;
  // ISO box "ftyp" with a HEIF brand
  if (data.length < 12 || data.toString("latin1", 4, 8) !== "ftyp") return false;
  return /^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(data.toString("latin1", 8, 12));
}

export async function heicToJpeg(
  name: string,
  mime: string,
  data: Buffer,
): Promise<{ name: string; mimeType: string; data: Buffer } | null> {
  if (!isHeic(name, mime, data) || data.length > MAX_HEIC_BYTES) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const spec = "heic-convert";
    const mod: any = await import(spec);
    const convert = mod.default ?? mod;
    const out: ArrayBuffer = await convert({ buffer: data, format: "JPEG", quality: 0.85 });
    const base = name.replace(/\.(heic|heif)$/i, "") || "photo";
    return { name: `${base}.jpg`, mimeType: "image/jpeg", data: Buffer.from(out) };
  } catch {
    return null; // kept as the original file; the agent is told it could not be opened
  }
}
