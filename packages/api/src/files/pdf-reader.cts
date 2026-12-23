/**
 * Standalone process that reads pages of one PDF, as text and as pictures. The document comes on
 * stdin and the request as JSON in the first argument. It writes one JSON line per finished page,
 * so what was read before a limit stopped the process is not lost.
 */
const { readFileSync } = require('node:fs') as typeof import('node:fs');
const { dirname, sep } = require('node:path') as typeof import('node:path');
const { getDocument, OPS } = require('pdfjs-dist/legacy/build/pdf.mjs') as Pick<
  typeof import('pdfjs-dist'),
  'getDocument' | 'OPS'
>;
type Page = import('pdfjs-dist').PDFPageProxy;

export interface PdfReadRequest {
  /** First page, counted from 1. */
  start: number;
  count: number;
  /** `auto`: only pages whose text does not say what is on them. */
  images: 'auto' | 'always' | 'never';
  /** A page that would go beyond this much text is left for the next call. */
  maxChars: number;
  /** The same for the pictures, in base64 characters. */
  maxImageChars: number;
  /** Longest side of a picture in pixels. */
  imageSize: number;
}

export interface PdfPageLine {
  page: number;
  text: string;
  /** JPEG in base64. */
  image?: string;
  /** The page holds a picture that is large enough to matter and is not returned here. */
  figures?: true;
  /** The page needs its picture, and it could not be made. */
  failed?: true;
}

export type PdfReaderLine =
  | { total: number }
  | PdfPageLine
  | { error: 'password' | 'invalid' | 'range' };

/** Below this, a page with a picture is taken for a scan that carries only a stamp or a number. */
const SPARSE_CHARS = 200;
/** Smaller pictures are logos, icons and rules. */
const FIGURE_PIXELS = 200 * 200;
/** Share of characters without a meaning from which the text of a page is taken for garbage. */
const GARBAGE_RATIO = 0.2;
const JPEG_QUALITY = 80;

const write = (line: PdfReaderLine): Promise<void> =>
  new Promise((resolve) => {
    process.stdout.write(`${JSON.stringify(line)}\n`, () => resolve());
  });

async function textOf(page: Page): Promise<string> {
  const { items } = await page.getTextContent();
  let text = '';
  for (const item of items) {
    if ('str' in item) {
      text += item.hasEOL ? `${item.str}\n` : item.str;
    }
  }
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Fonts without a mapping to Unicode come out as private or replacement characters. */
function isGarbage(text: string): boolean {
  const unknown = text.match(/[\u0000-\u0008\u000e-\u001f\ue000-\uf8ff\ufffd]/g)?.length ?? 0;
  return unknown > text.length * GARBAGE_RATIO;
}

async function hasFigure(page: Page): Promise<boolean> {
  const { fnArray, argsArray } = await page.getOperatorList();
  return fnArray.some((fn, index) => {
    const args: unknown = argsArray[index];
    if (!Array.isArray(args)) {
      return false;
    }
    if (fn === OPS.paintImageXObject) {
      return Number(args[1]) * Number(args[2]) >= FIGURE_PIXELS;
    }
    if (fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject) {
      const image = args[0] as { width?: number; height?: number } | undefined;
      return (image?.width ?? 0) * (image?.height ?? 0) >= FIGURE_PIXELS;
    }
    return false;
  });
}

interface Canvas {
  canvas: HTMLCanvasElement & { toBuffer(type: 'image/jpeg', quality: number): Buffer };
  context: CanvasRenderingContext2D;
}
interface CanvasFactory {
  create(width: number, height: number): Canvas;
  destroy(canvas: Canvas): void;
}

async function pictureOf(page: Page, factory: CanvasFactory, size: number): Promise<string> {
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: size / Math.max(width, height) });
  const target = factory.create(
    Math.max(1, Math.round(viewport.width)),
    Math.max(1, Math.round(viewport.height)),
  );
  try {
    await page.render({
      canvas: target.canvas,
      canvasContext: target.context,
      viewport,
      background: '#ffffff',
    }).promise;
    return target.canvas.toBuffer('image/jpeg', JPEG_QUALITY).toString('base64');
  } finally {
    factory.destroy(target);
  }
}

async function readPage(
  page: Page,
  factory: CanvasFactory,
  { images, imageSize }: PdfReadRequest,
): Promise<Omit<PdfPageLine, 'page'>> {
  const raw = await textOf(page);
  const text = isGarbage(raw) ? '' : raw;
  const figures = images !== 'always' && text !== '' && (await hasFigure(page).catch(() => false));
  const sparse = text === '' || (figures && text.replace(/\s/g, '').length < SPARSE_CHARS);
  if (images === 'always' || (images === 'auto' && sparse)) {
    try {
      return { text, image: await pictureOf(page, factory, imageSize) };
    } catch {
      return { text, failed: true };
    }
  }
  return { text, ...((figures || sparse) && { figures: true }) };
}

async function read(): Promise<void> {
  const request = JSON.parse(process.argv[2]) as PdfReadRequest;
  const input = readFileSync(0);
  const root = dirname(require.resolve('pdfjs-dist/package.json')) + sep;
  const task = getDocument({
    data: new Uint8Array(input.buffer, input.byteOffset, input.byteLength),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    /** Scans are often JBIG2 or JPEG 2000, which only the WebAssembly decoders read. */
    wasmUrl: `${root}wasm${sep}`,
    iccUrl: `${root}iccs${sep}`,
    cMapUrl: `${root}cmaps${sep}`,
    cMapPacked: true,
    standardFontDataUrl: `${root}standard_fonts${sep}`,
    verbosity: 0,
  });
  const document = await task.promise.catch((error: unknown) => {
    const name = error instanceof Error ? error.name : '';
    return name === 'PasswordException' ? ('password' as const) : ('invalid' as const);
  });
  if (typeof document === 'string') {
    return write({ error: document });
  }
  await write({ total: document.numPages });
  if (request.start > document.numPages) {
    return write({ error: 'range' });
  }

  const factory = document.canvasFactory as CanvasFactory;
  const end = Math.min(document.numPages, request.start + request.count - 1);
  let chars = 0;
  let imageChars = 0;
  for (let number = request.start; number <= end; number++) {
    const page = await document.getPage(number);
    const result = await readPage(page, factory, request);
    page.cleanup();
    chars += result.text.length;
    imageChars += result.image?.length ?? 0;
    /** The first page is always returned, so that a caller can go on from any page. */
    const over = chars > request.maxChars || imageChars > request.maxImageChars;
    if (over && number > request.start) {
      return;
    }
    await write({ page: number, ...result });
    if (over) {
      return;
    }
  }
}

void read().then(
  () => process.exit(0),
  () => process.exit(1),
);
