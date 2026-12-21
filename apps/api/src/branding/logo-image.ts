/**
 * The logo, checked.
 *
 * A logo is an IMAGE that a browser will render on every page of the product,
 * on the admin end and on the employee end. That makes it an attack surface
 * and a cost, so the file is checked before a single byte of it is stored:
 *
 *   • the TYPE is decided by the magic bytes, not by what the client says it
 *     is - a file that claims to be a PNG and is not, is not a PNG;
 *   • SVG is refused: it carries script, and a script that runs on every page
 *     of the payroll product is not a logo;
 *   • the SIZE is bounded, because a logo is small and a logo that is not
 *     small is not a logo;
 *   • the DIMENSIONS are read from the file itself and bounded, because a
 *     200 KB file can claim to be 100000 x 100000 and exhaust the memory of
 *     every renderer that draws it (PDFKit included);
 *   • the NAME is a single safe path segment, so it cannot climb out of the
 *     tenant's own prefix in the object store.
 *
 * Every refusal says what was wrong. "Invalid image" is how a person
 * uploading the wrong file gives up and sends a screenshot instead.
 */

/** The largest a logo may be. A logo is small; 200 KB is generous. */
export const MAX_LOGO_BYTES = 200 * 1024;

/** The widest a logo may be, in pixels. */
export const MAX_LOGO_EDGE = 2000;

/** The most pixels a logo may have. */
export const MAX_LOGO_PIXELS = 4_000_000;

/**
 * A refusal from the logo checker.
 *
 * It is a `BadRequestException` in the API layer: the file is the caller's
 * problem to fix, not the server's.
 */
export class LogoRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LogoRejected';
  }
}

export interface LogoImage {
  /** The content type, decided by the magic bytes. */
  readonly contentType: 'image/png' | 'image/jpeg';
  readonly width: number;
  readonly height: number;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

/**
 * What the file IS, read from its first bytes.
 *
 * The declared content type is not evidence: a browser, a mail client and a
 * script all name a file whatever they like. The magic bytes are the file
 * telling the truth about itself.
 */
export function inspectLogo(bytes: Buffer): LogoImage {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new LogoRejected('the logo file is empty');
  }
  if (bytes.length > MAX_LOGO_BYTES) {
    throw new LogoRejected(
      `the logo is ${bytes.length} bytes; a logo may be at most ${MAX_LOGO_BYTES} bytes`,
    );
  }
  if (bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    const size = pngSize(bytes);
    assertSize(size.width, size.height);
    return { contentType: 'image/png', width: size.width, height: size.height };
  }
  if (bytes.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)) {
    const size = jpegSize(bytes);
    assertSize(size.width, size.height);
    return { contentType: 'image/jpeg', width: size.width, height: size.height };
  }
  throw new LogoRejected(
    'the logo must be a PNG or a JPEG image (SVG is refused: it can carry script)',
  );
}

/**
 * The size of a PNG, from its IHDR chunk.
 *
 * The IHDR is the first chunk of a PNG and always carries the dimensions.
 */
function pngSize(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 24 || bytes.subarray(12, 16).toString('latin1') !== 'IHDR') {
    throw new LogoRejected('the PNG is truncated: it carries no image header');
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * The size of a JPEG, from its first frame header.
 *
 * A JPEG is a sequence of markers; the frame header (SOFn) carries the
 * dimensions. The scan is bounded: a file that never reaches a frame header
 * is refused rather than read to the end.
 */
function jpegSize(bytes: Buffer): { width: number; height: number } {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    // A standalone marker (no length): restart markers and padding.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xda) {
      // Start of scan: the dimensions were in a frame header, and there was
      // none.
      break;
    }
    const length = bytes.readUInt16BE(offset + 2);
    // SOFn: the frame headers that carry the size (C0-CF, except C4, C8, CC).
    const isFrame = (marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (offset + 9 > bytes.length) break;
      const height = bytes.readUInt16BE(offset + 5);
      const width = bytes.readUInt16BE(offset + 7);
      return { width, height };
    }
    if (length < 2) break;
    offset += 2 + length;
  }
  throw new LogoRejected('the JPEG is truncated: it carries no image header');
}

function assertSize(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new LogoRejected('the image carries no usable dimensions');
  }
  if (width > MAX_LOGO_EDGE || height > MAX_LOGO_EDGE) {
    throw new LogoRejected(
      `the logo is ${width}x${height} pixels; a logo may be at most ${MAX_LOGO_EDGE}x${MAX_LOGO_EDGE}`,
    );
  }
  if (width * height > MAX_LOGO_PIXELS) {
    throw new LogoRejected(
      `the logo has ${width * height} pixels; a logo may have at most ${MAX_LOGO_PIXELS}`,
    );
  }
}

/**
 * The name of the logo file, checked.
 *
 * The name becomes a path segment in the object store, so it may not be a
 * path, a traversal, a hidden file or anything outside a small safe set. A
 * name that tries to escape is REFUSED, not repaired: a repaired name is a
 * name the operator did not choose.
 */
export function safeLogoFileName(name: string): string {
  const value = String(name ?? '').trim();
  if (value.length === 0) {
    throw new LogoRejected('the logo file has no name');
  }
  if (value.length > 120) {
    throw new LogoRejected('the logo file name is too long');
  }
  if (value.includes('/') || value.includes('\\')) {
    throw new LogoRejected(`the logo file name may not contain a path: "${value}"`);
  }
  if (value === '.' || value === '..' || value.startsWith('.')) {
    throw new LogoRejected(`the logo file name may not start with a dot: "${value}"`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new LogoRejected(
      `the logo file name may only contain letters, digits, dot, dash and underscore: "${value}"`,
    );
  }
  return value;
}

/**
 * The declared content type, when it disagrees with the file.
 *
 * A mismatch is refused: it means the caller and the file disagree about
 * what is being uploaded, and a logo is not worth a guess.
 */
export function assertDeclaredTypeMatches(declared: string | undefined, sniffed: string): void {
  const value = String(declared ?? '').trim().toLowerCase().split(';')[0]!.trim();
  if (value.length === 0) return;
  if (value === 'application/octet-stream' || value === 'binary/octet-stream') return;
  if (value === sniffed) return;
  throw new LogoRejected(
    `the file says it is "${value}" but its bytes are ${sniffed}`,
  );
}
