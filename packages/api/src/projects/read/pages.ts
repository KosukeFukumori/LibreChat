import sharp from 'sharp';
import type { ProjectContextReader } from '../message';
import type { PdfReadResult } from '~/files/pdf-pages';
import type { ProjectFileRecord } from '../resources';
import { getKind, readText, toContextFile } from '../message';
import { AttachmentSizeError } from '~/files/encode/utils';
import { readPdfPages } from '~/files/pdf-pages';

/**
 * プロジェクトのファイルを、ページ単位で文字と画像にして読む。
 *
 * PDF は文字の層があれば文字を、スキャンのように文字がなければページの画像を返す。
 * 文字のファイルは一定の長さで区切り、1 区切りを 1 ページとして扱う。
 */

/** 文字のファイルの 1 ページ分。行の切れ目で区切るので、実際の長さは前後する。 */
export const TEXT_PAGE_CHARS = 4_000;
/** 原本の PDF と画像を読む大きさの上限。 */
const MAX_SOURCE_BYTES = 100 * 1024 * 1024;
/**
 * 1 回に返す画像の合計（base64 の文字数）。agents SDK は 1 件のツール結果で 500 万文字を超える
 * 画像を捨てるので、その手前で止める。
 */
const MAX_IMAGE_CHARS = 4_000_000;
const JPEG_QUALITY = 85;

/** `auto`: 文字だけでは中身が分からないページだけを画像にする。 */
export type PageImages = 'auto' | 'always' | 'never';

export interface FilePage {
  page: number;
  text: string;
  /** JPEG の base64。 */
  image?: string;
  /** 文字に表れない図や画像があるが、画像は付けていない。 */
  figures?: boolean;
  /** 画像にする必要があるのに、できなかった。 */
  failed?: boolean;
}

export type FileReadErrorCode =
  | 'password'
  | 'range'
  | 'limit'
  | 'too_large'
  | 'no_images'
  | 'unreadable';

export type FileReadResult =
  | {
      ok: true;
      kind: 'pdf' | 'text' | 'image';
      total: number;
      pages: FilePage[];
      /** 続きがあるときの、次に読むページ。 */
      next?: number;
    }
  | { ok: false; error: { code: FileReadErrorCode; total?: number } };

export interface FileReadRequest {
  file: ProjectFileRecord;
  read: ProjectContextReader;
  start: number;
  count: number;
  images: PageImages;
  limits: { maxChars: number; imageSize: number; timeoutMs: number; maxMemoryMiB: number };
  signal?: AbortSignal;
}

const failure = (code: FileReadErrorCode, total?: number): FileReadResult => ({
  ok: false,
  error: { code, ...(total != null && { total }) },
});

/** 行の途中で切らないように区切る。1 行が長すぎるときだけ、その行を分ける。 */
export function splitText(text: string, size: number = TEXT_PAGE_CHARS): string[] {
  const pages: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) {
      const line = text.lastIndexOf('\n', end - 1);
      if (line > start) {
        end = line + 1;
      } else if (/[\ud800-\udbff]/.test(text[end - 1])) {
        end -= 1;
      }
    }
    pages.push(text.slice(start, end));
    start = end;
  }
  return pages;
}

function readTextPages(text: string, { start, count, limits }: FileReadRequest): FileReadResult {
  const all = splitText(text);
  if (start > all.length) {
    return failure('range', all.length);
  }
  const pages: FilePage[] = [];
  let chars = 0;
  for (let page = start; page <= all.length && pages.length < count; page++) {
    chars += all[page - 1].length;
    if (pages.length > 0 && chars > limits.maxChars) {
      break;
    }
    pages.push({ page, text: all[page - 1] });
  }
  const next = start + pages.length;
  return {
    ok: true,
    kind: 'text',
    total: all.length,
    pages,
    ...(next <= all.length && { next }),
  };
}

async function readImage(source: Buffer, size: number): Promise<string> {
  const image = await sharp(source)
    .rotate()
    .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
  return image.toString('base64');
}

function toPdfResult(result: PdfReadResult, start: number): FileReadResult {
  if (!result.ok) {
    const { code, total } = result.error;
    return failure(code === 'invalid' ? 'unreadable' : code, total);
  }
  const { total, pages } = result;
  if (pages.length === 0) {
    return failure('limit', total);
  }
  const next = start + pages.length;
  return { ok: true, kind: 'pdf', total, pages, ...(next <= total && { next }) };
}

/**
 * ファイルを読む。読めない理由は `error.code` で返し、保存先の障害と中断だけを例外にする。
 * PDF の原本が壊れていても、アップロード時に抽出した文字があればそれを返す。
 */
export async function readProjectFile(request: FileReadRequest): Promise<FileReadResult> {
  const { file, read, start, count, images, limits, signal } = request;
  const kind = getKind(file);
  const extracted = typeof file.text === 'string' && file.text !== '' ? file.text : null;
  try {
    if (kind === 'image') {
      if (images === 'never') {
        return failure('no_images');
      }
      if (start > 1) {
        return failure('range', 1);
      }
      const source = await read(toContextFile(file, 'provider'), MAX_SOURCE_BYTES);
      const image = source && (await readImage(source, limits.imageSize).catch(() => null));
      return image
        ? { ok: true, kind, total: 1, pages: [{ page: 1, text: '', image }] }
        : failure('unreadable');
    }
    if (kind === 'pdf') {
      const source = await read(toContextFile(file, 'provider'), MAX_SOURCE_BYTES);
      const result = source
        ? toPdfResult(
            await readPdfPages(
              source,
              {
                start,
                count,
                images,
                maxChars: limits.maxChars,
                maxImageChars: MAX_IMAGE_CHARS,
                imageSize: limits.imageSize,
              },
              { timeoutMs: limits.timeoutMs, maxMemoryMiB: limits.maxMemoryMiB, signal },
            ),
            start,
          )
        : failure('unreadable');
      if (result.ok || result.error.code !== 'unreadable' || extracted == null) {
        return result;
      }
    }
    const text = extracted ?? (kind === 'text' ? await readText(file, read) : null);
    return text == null ? failure('unreadable') : readTextPages(text, request);
  } catch (error) {
    if (error instanceof AttachmentSizeError) {
      return failure('too_large');
    }
    throw error;
  }
}
