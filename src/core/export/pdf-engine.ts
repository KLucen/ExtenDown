import {
  PDFDocument, PDFHexString, PDFName, PDFOperator, TextRenderingMode, beginText, endText, rgb,
  setFontAndSize, setTextMatrix, setTextRenderingMode, showText,
} from 'pdf-lib';

const POINTS_PER_MM = 72 / 25.4;
const GLYPHS_PER_FONT = 240;

export interface PdfText {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function unicodeHex(character: string): string {
  return character.split('').map(unit => unit.charCodeAt(0).toString(16).padStart(4, '0')).join('');
}

export async function createPdf(widthMm: number, heightMm: number, title: string) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setCreator('ExtenDown');
  const width = widthMm * POINTS_PER_MM;
  const height = heightMm * POINTS_PER_MM;
  const glyphCodes = new Map<string, { font: number; code: number }>();
  const fonts: string[][] = [];
  const layers: { page: ReturnType<typeof pdf.addPage>; text: readonly PdfText[] }[] = [];

  async function addPage(
    jpeg: Uint8Array, marginMm: number, contentWidthMm: number, imageHeightMm: number,
    background: readonly [number, number, number], text: readonly PdfText[],
  ) {
    const page = pdf.addPage([width, height]);
    page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(...background) });
    const image = await pdf.embedJpg(jpeg);
    page.drawImage(image, {
      x: marginMm * POINTS_PER_MM, y: height - (marginMm + imageHeightMm) * POINTS_PER_MM,
      width: contentWidthMm * POINTS_PER_MM, height: imageHeightMm * POINTS_PER_MM,
    });
    layers.push({ page, text });
    for (const run of text) {
      for (const character of run.text) {
        if (glyphCodes.has(character)) continue;
        if (!fonts.length || fonts[fonts.length - 1].length === GLYPHS_PER_FONT) fonts.push([]);
        const font = fonts[fonts.length - 1];
        font.push(character);
        glyphCodes.set(character, { font: fonts.length - 1, code: font.length });
      }
    }
  }

  async function save() {
    // The page image supplies the visible glyphs. Empty Type 3 glyphs give the
    // transparent text layer geometry and map the original text to Unicode.
    const { context } = pdf;
    const blankGlyph = context.register(context.flateStream('1000 0 0 0 1000 1000 d1'));
    const fontRefs = fonts.map(characters => {
      const mappings = characters.map((character, index) =>
        `<${(index + 1).toString(16).padStart(2, '0')}> <${unicodeHex(character)}>`);
      const groups = [];
      for (let index = 0; index < mappings.length; index += 100) {
        const group = mappings.slice(index, index + 100);
        groups.push(`${group.length} beginbfchar\n${group.join('\n')}\nendbfchar`);
      }
      const toUnicode = context.register(context.flateStream([
        '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
        '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
        '/CMapName /ExtenDownUnicode def', '/CMapType 2 def',
        '1 begincodespacerange', '<00> <ff>', 'endcodespacerange', ...groups,
        'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end',
      ].join('\n')));
      const names = characters.map((_, index) => PDFName.of(`g${index + 1}`));
      return context.register(context.obj({
        Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: Object.fromEntries(names.map(name => [name.decodeText(), blankGlyph])),
        Encoding: { Type: 'Encoding', Differences: [1, ...names] },
        FirstChar: 1, LastChar: names.length, Widths: names.map(() => 1000), Resources: {}, ToUnicode: toUnicode,
      }));
    });
    for (const { page, text } of layers) {
      const keys = new Map<number, PDFName>();
      const operators: PDFOperator[] = [beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
      for (const run of text) {
        const characters = [...run.text];
        const advance = run.width / characters.length;
        let fontIndex = -1;
        let codes = '';
        let left = run.x;
        function append() {
          if (!codes) return;
          let name = keys.get(fontIndex);
          if (!name) {
            name = PDFName.of(`EDText${fontIndex}`);
            page.node.setFontDictionary(name, fontRefs[fontIndex]);
            keys.set(fontIndex, name);
          }
          operators.push(setFontAndSize(name, 1), setTextMatrix(advance, 0, 0, run.height, left, height - run.y),
            showText(PDFHexString.of(codes)));
        }
        characters.forEach((character, index) => {
          const { font, code } = glyphCodes.get(character)!;
          if (font !== fontIndex) {
            append();
            codes = '';
            fontIndex = font;
            left = run.x + index * advance;
          }
          codes += code.toString(16).padStart(2, '0');
        });
        append();
      }
      operators.push(endText());
      // A page can contain many short text spans. Avoid spreading the full
      // operator list into a single JavaScript call.
      for (let index = 0; index < operators.length; index += 1024) {
        page.pushOperators(...operators.slice(index, index + 1024));
      }
    }
    return pdf.save();
  }

  return { addPage, save };
}
