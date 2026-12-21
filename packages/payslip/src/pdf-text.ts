/**
 * A minimal PDF text extractor.
 *
 * It exists so the payslip can be read back OUT of the PDF bytes and compared
 * with the model it was rendered from. That is the only honest round-trip:
 * asserting that the renderer put the right string in is not the same as
 * proving the document carries it.
 *
 * It is product code because the product needs it: a protected payslip is
 * ciphertext until the password opens it, and the package that writes the
 * document has to be able to read it back (see `security.ts`).
 *
 * It understands exactly what this product's PDF writer produces:
 *   • uncompressed content streams (the renderer pins `compress: false`, so
 *     the bytes of a payslip do not depend on a zlib build);
 *   • embedded TrueType fonts, whose two-byte glyph codes are mapped back to
 *     characters through the /ToUnicode CMap the writer emits.
 *
 * It is NOT a general PDF reader: it understands the object layout PDFKit
 * writes, and nothing else.
 */

/** The body of every indirect object, by object number. */
function objects(pdf: string): Map<number, string> {
  const out = new Map<number, string>();
  const pattern = /(\d+) 0 obj\n([\s\S]*?)\nendobj/g;
  let match = pattern.exec(pdf);
  while (match !== null) {
    out.set(Number(match[1]), match[2]!);
    match = pattern.exec(pdf);
  }
  return out;
}

/** The bytes of an object that is a stream. */
function streamOf(body: string): string {
  const marker = 'stream';
  const index = body.indexOf(marker);
  if (index === -1) return '';
  let start = index + marker.length;
  if (body[start] === '\r') start += 1;
  if (body[start] === '\n') start += 1;
  const end = body.indexOf('endstream', start);
  return end === -1 ? '' : body.slice(start, end);
}

/** The character map of one font: glyph code → character. */
function toUnicodeMap(bodies: Map<number, string>, fontObject: number): Map<number, string> {
  const map = new Map<number, string>();
  const body = bodies.get(fontObject);
  if (!body) return map;
  const reference = /\/ToUnicode (\d+) 0 R/.exec(body);
  if (!reference) return map;
  const target = bodies.get(Number(reference[1]));
  if (!target) return map;
  const cmap = streamOf(target);
  if (!cmap.includes('begincmap')) return map;

  for (const block of cmap.match(/beginbfrange([\s\S]*?)endbfrange/g) ?? []) {
    for (const line of block.split('\n')) {
      const range = /^<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]*)\]/.exec(line.trim());
      if (!range) continue;
      const lo = parseInt(range[1]!, 16);
      // The destinations are angle-bracketed GROUPS, and a group may hold
      // SEVERAL code points: a ligature glyph ("fi", "ff") stands for more
      // than one character, and the writer says so by listing both.
      //
      // Splitting the array on whitespace - as if every group were one
      // number - breaks the array in two ways at once: a ligature's second
      // code point becomes an extra destination (which shifts every later
      // glyph onto the wrong character), and the ligature itself loses the
      // characters it stood for.
      const destinations = [...range[3]!.matchAll(/<([0-9a-fA-F\s]+)>/g)].map((match) =>
        match[1]!.trim(),
      );
      destinations.forEach((destination, offset) => {
        const characters = destination
          .split(/\s+/)
          .filter(Boolean)
          .map((hex) => String.fromCodePoint(parseInt(hex, 16)))
          .join('');
        map.set(lo + offset, characters);
      });
    }
  }

  for (const block of cmap.match(/beginbfchar([\s\S]*?)endbfchar/g) ?? []) {
    for (const line of block.split('\n')) {
      const pair = /^<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(line.trim());
      if (!pair) continue;
      map.set(parseInt(pair[1]!, 16), String.fromCodePoint(parseInt(pair[2]!, 16)));
    }
  }
  return map;
}

/** One page: its content stream and the font it may use. */
interface Page {
  content: string;
  /** Font resource name (F1, F2, ...) → the font's character map. */
  fonts: Map<string, Map<number, string>>;
}

function pages(bodies: Map<number, string>): Page[] {
  const found: Page[] = [];
  for (const body of bodies.values()) {
    if (!/\/Type\s*\/Page[^s]/.test(body)) continue;
    const contents = /\/Contents\s+(\d+) 0 R/.exec(body);
    if (!contents) continue;
    const content = bodies.get(Number(contents[1]));
    if (!content) continue;

    const fonts = new Map<string, Map<number, string>>();
    // The page's resources may be inline or an indirect reference.
    const resourcesReference = /\/Resources\s+(\d+) 0 R/.exec(body);
    const resources = resourcesReference ? bodies.get(Number(resourcesReference[1])) : body;
    const fontDictionary = resources ? /\/Font\s*<<([\s\S]*?)>>/.exec(resources) : null;
    if (fontDictionary) {
      for (const entry of fontDictionary[1]!.matchAll(/\/(\w+)\s+(\d+) 0 R/g)) {
        fonts.set(entry[1]!, toUnicodeMap(bodies, Number(entry[2])));
      }
    }
    found.push({ content: streamOf(content), fonts });
  }
  return found;
}

/**
 * The text of a PDF, one entry per text-showing operation.
 *
 * A run is the concatenation of the hex chunks of one operator: PDFKit splits
 * a line into chunks when it applies kerning, and the chunks belong to the
 * same word. The character map of the font in use (`Tf`) is the one that
 * applies - two embedded fonts number their glyphs independently.
 */
export function extractPdfText(pdf: Buffer): string[] {
  const bodies = objects(pdf.toString('latin1'));
  const lines: string[] = [];

  for (const page of pages(bodies)) {
    let current: Map<number, string> | null = null;
    const pattern = /\/(\w+)\s+[\d.]+\s+Tf|\[([^\]]*)\]\s*TJ|<([0-9a-fA-F]+)>\s*Tj/g;
    let match = pattern.exec(page.content);
    while (match !== null) {
      if (match[1] !== undefined) {
        current = page.fonts.get(match[1]) ?? null;
      } else {
        const chunks: string[] = [];
        if (match[2] !== undefined) {
          for (const hex of match[2].match(/<([0-9a-fA-F]*)>/g) ?? []) chunks.push(hex.slice(1, -1));
        } else if (match[3] !== undefined) {
          chunks.push(match[3]);
        }
        // An embedded font uses two-byte codes; a standard font one byte.
        const width = current && current.size > 0 ? 4 : 2;
        let text = '';
        for (const chunk of chunks) {
          for (let index = 0; index + width <= chunk.length; index += width) {
            const code = parseInt(chunk.slice(index, index + width), 16);
            text += current ? current.get(code) ?? '' : String.fromCharCode(code);
          }
        }
        if (text.length > 0) lines.push(text);
      }
      match = pattern.exec(page.content);
    }
  }
  return lines;
}

/** The whole text of a PDF, joined with newlines. */
export function pdfText(pdf: Buffer): string {
  return extractPdfText(pdf).join('\n');
}
