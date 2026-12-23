import sharp from 'sharp';
import type { PdfReadRequest } from './pdf-pages';
import { createPdf } from './encode/pdf.fixture';
import { readPdfPages } from './pdf-pages';

jest.setTimeout(60_000);

const limits = { timeoutMs: 30_000, maxMemoryMiB: 1024 };
const request = (overrides: Partial<PdfReadRequest> = {}): PdfReadRequest => ({
  start: 1,
  count: 10,
  images: 'auto',
  maxChars: 10_000,
  maxImageChars: 4_000_000,
  imageSize: 800,
  ...overrides,
});

const long = Array(8).fill('A sentence that is long enough for a page of text.').join('\n');
let scan: { jpeg: Buffer; width: number; height: number };

beforeAll(async () => {
  const [width, height] = [850, 1100];
  const jpeg = await sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 30, b: 30 } },
  })
    .jpeg()
    .toBuffer();
  scan = { jpeg, width, height };
});

describe('readPdfPages', () => {
  it('returns text where a page has it and a picture where it is a scan', async () => {
    const pdf = createPdf([{ text: long }, { scan }]);

    const result = await readPdfPages(pdf, request(), limits);

    if (!result.ok) {
      throw new Error(result.error.code);
    }
    expect(result).toMatchObject({ total: 2, stopped: false });
    const [first, second] = result.pages;
    expect(first.text).toContain('A sentence that is long enough');
    expect(first.image).toBeUndefined();
    expect(second.text).toBe('');
    const picture = sharp(Buffer.from(second.image ?? '', 'base64'));
    const { format, width, height } = await picture.metadata();
    expect(format).toBe('jpeg');
    expect(Math.max(width ?? 0, height ?? 0)).toBeLessThanOrEqual(800);
    const { dominant } = await picture.stats();
    expect(dominant.r).toBeGreaterThan(150);
    expect(dominant.g).toBeLessThan(80);
  });

  it('follows the request for pictures', async () => {
    const pdf = createPdf([{ text: long }, { scan }]);

    const [always, never] = await Promise.all([
      readPdfPages(pdf, request({ images: 'always' }), limits),
      readPdfPages(pdf, request({ images: 'never' }), limits),
    ]);

    expect(always.ok && always.pages.map(({ image }) => image != null)).toEqual([true, true]);
    expect(never.ok && never.pages.map(({ image }) => image != null)).toEqual([false, false]);
    expect(never.ok && never.pages[1].figures).toBe(true);
  });

  it('reads the asked pages only', async () => {
    const pdf = createPdf(['one', 'two', 'three', 'four'].map((text) => ({ text })));

    const result = await readPdfPages(pdf, request({ start: 2, count: 2 }), limits);

    expect(result).toMatchObject({ ok: true, total: 4 });
    expect(result.ok && result.pages.map(({ page, text }) => [page, text])).toEqual([
      [2, 'two'],
      [3, 'three'],
    ]);
  });

  it('stops before a page that would exceed the characters, but returns at least one', async () => {
    const pdf = createPdf([{ text: long }, { text: long }]);

    const result = await readPdfPages(pdf, request({ maxChars: 500 }), limits);

    expect(result.ok && result.pages.map(({ page }) => page)).toEqual([1]);
  });

  it('names a page that does not exist and a file that is not a PDF', async () => {
    const [beyond, broken] = await Promise.all([
      readPdfPages(createPdf([{ text: 'one' }]), request({ start: 5 }), limits),
      readPdfPages(Buffer.from('not a pdf'), request(), limits),
    ]);

    expect(beyond).toEqual({ ok: false, error: { code: 'range', total: 1 } });
    expect(broken).toMatchObject({ ok: false, error: { code: 'invalid' } });
  });

  it('gives up when the time is over', async () => {
    const result = await readPdfPages(createPdf([{ scan }]), request(), {
      ...limits,
      timeoutMs: 1,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'limit' } });
  });

  it('throws when the caller cancels', async () => {
    const controller = new AbortController();
    const reading = readPdfPages(createPdf([{ scan }]), request(), {
      ...limits,
      signal: controller.signal,
    });
    controller.abort(new Error('cancelled'));

    await expect(reading).rejects.toThrow('cancelled');
  });
});
