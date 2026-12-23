import sharp from 'sharp';
import { FileContext, FileSources } from 'librechat-data-provider';
import type { ProjectFileRecord } from '../resources';
import type { FileReadRequest } from './pages';
import { AttachmentSizeError } from '~/files/encode/utils';
import { createPdf } from '~/files/encode/pdf.fixture';
import { readProjectFile, splitText } from './pages';

jest.setTimeout(60_000);

const record = (overrides: Partial<ProjectFileRecord>): ProjectFileRecord =>
  ({
    file_id: 'f',
    user: 'owner',
    filename: 'file',
    filepath: '/uploads/f',
    type: 'application/pdf',
    bytes: 1,
    source: FileSources.local,
    context: FileContext.message_attachment,
    ...overrides,
  }) as ProjectFileRecord;

const read = (file: Partial<ProjectFileRecord>, request: Partial<FileReadRequest> = {}) =>
  readProjectFile({
    file: record(file),
    read: async () => null,
    start: 1,
    count: 5,
    images: 'auto',
    limits: { maxChars: 10_000, imageSize: 400, timeoutMs: 30_000, maxMemoryMiB: 1024 },
    ...request,
  });

const picture = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .png()
    .toBuffer();

describe('splitText', () => {
  it('splits at line ends and loses nothing', () => {
    const text = Array.from({ length: 40 }, (_, line) => `line ${line}\n`).join('');

    const pages = splitText(text, 50);

    expect(pages.join('')).toBe(text);
    expect(pages.every((page) => page.length <= 50 && page.endsWith('\n'))).toBe(true);
  });

  it('splits a line that is longer than a page without breaking a character', () => {
    const text = '😀'.repeat(30);

    const pages = splitText(text, 7);

    expect(pages.join('')).toBe(text);
    expect(pages.every((page) => !page.includes('\ufffd') && page.length % 2 === 0)).toBe(true);
  });
});

describe('readProjectFile', () => {
  const lines = Array.from({ length: 900 }, (_, line) => `line ${line} of the text\n`).join('');

  it('reads stored text by page and says where it goes on', async () => {
    const starts: number[] = [];
    let text = '';
    for (let start: number | undefined = 1; start != null; ) {
      starts.push(start);
      const result = await read({ type: 'text/plain', text: lines }, { start, count: 2 });
      if (!result.ok) {
        throw new Error(result.error.code);
      }
      text += result.pages.map((page) => page.text).join('');
      start = result.next;
    }

    expect(starts).toEqual([1, 3, 5]);
    expect(text).toBe(lines);
  });

  it('keeps to the characters of one call', async () => {
    const limits = { maxChars: 5_000, imageSize: 400, timeoutMs: 1_000, maxMemoryMiB: 256 };

    const result = await read({ type: 'text/plain', text: lines }, { limits });

    expect(result).toMatchObject({ ok: true, next: 2 });
  });

  it('reads a text file without stored text from its original', async () => {
    const result = await read(
      { type: 'text/csv' },
      { read: async () => Buffer.from('a,b\n1,2\n') },
    );

    expect(result).toEqual({
      ok: true,
      kind: 'text',
      total: 1,
      pages: [{ page: 1, text: 'a,b\n1,2\n' }],
    });
  });

  it('turns an image into a JPEG of the configured size', async () => {
    const source = await picture(1000, 500);

    const result = await read({ type: 'image/png' }, { read: async () => source });

    const image = result.ok ? (result.pages[0].image ?? '') : '';
    const { format, width, height } = await sharp(Buffer.from(image, 'base64')).metadata();
    expect({ format, width, height }).toEqual({ format: 'jpeg', width: 400, height: 200 });
  });

  it('does not read an image for a model that cannot see it', async () => {
    const reader = jest.fn();

    const result = await read({ type: 'image/png' }, { read: reader, images: 'never' });

    expect(result).toEqual({ ok: false, error: { code: 'no_images' } });
    expect(reader).not.toHaveBeenCalled();
  });

  it('reads the pages of a PDF, not the text stored at upload', async () => {
    const pdf = createPdf([{ text: 'first page' }, { text: 'second page' }]);

    const result = await read({ text: 'stored' }, { read: async () => pdf, count: 1 });

    expect(result).toMatchObject({ ok: true, kind: 'pdf', total: 2, next: 2 });
    expect(result.ok && result.pages[0].text).toBe('first page');
  });

  it('falls back to the stored text of a PDF whose original is damaged or gone', async () => {
    const damaged = await read({ text: 'stored' }, { read: async () => Buffer.from('broken') });
    const gone = await read({ text: 'stored' });
    const nothing = await read({});

    for (const result of [damaged, gone]) {
      expect(result).toMatchObject({
        ok: true,
        kind: 'text',
        pages: [{ page: 1, text: 'stored' }],
      });
    }
    expect(nothing).toEqual({ ok: false, error: { code: 'unreadable' } });
  });

  it('names a page beyond the end and a file that is too large', async () => {
    const beyond = await read({ type: 'text/plain', text: 'short' }, { start: 4 });
    const large = await read(
      {},
      {
        read: async () => {
          throw new AttachmentSizeError('f', 'file', 1);
        },
      },
    );

    expect(beyond).toEqual({ ok: false, error: { code: 'range', total: 1 } });
    expect(large).toEqual({ ok: false, error: { code: 'too_large' } });
  });

  it('lets a storage failure through', async () => {
    const failing = read(
      {},
      {
        read: async () => {
          throw new Error('storage is down');
        },
      },
    );

    await expect(failing).rejects.toThrow('storage is down');
  });
});
