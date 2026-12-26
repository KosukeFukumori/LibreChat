import type { TChatProjectFileDelivery, TChatProjectFileMode } from './types';
import type { RegexLike } from './types/files';
import {
  getFileSearchAccept,
  canToolResourceConsume,
  isNativelyReadableText,
  TEXTUAL_APPLICATION_MIME_TYPES,
} from './resolve-llm-delivery-path';
import { EToolResources } from './types/tools';

/**
 * プロジェクトのファイルをチャットへ渡す方法の判定。
 *
 * 保存するのは利用者が選んだ「モード」だけで、実際の渡し方はその時点でファイル検索が使えるか
 * どうかから毎回求める。サーバーと画面の両方がここの関数を使い、表示と実際の動きをずらさない。
 */

/** 画像エンコーダーが扱える形式。SVG は寸法を持たず送れないため含めない。 */
const CONTEXT_IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp)$/;
const UPLOAD_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * 文字を抽出していなくても「常に渡す」にできる形式を、DB の `$regex` で使える正規表現の文字列にしたもの。
 * `canProjectFileUseContext` の形式による判定と同じ集合を表す（抽出済みの文字による判定は別に行う）。
 */
export const PROJECT_CONTEXT_MIME_PATTERN = `^(text/|(${[
  'image/(png|jpe?g|gif|webp)',
  'application/pdf',
  'message/rfc822',
  ...[...TEXTUAL_APPLICATION_MIME_TYPES].map(escapeRegex),
].join('|')})(;|$))`;

/** 見積もりの係数。PDF と画像は agents SDK のトークン概算に合わせている。 */
const PDF_BASE64_CHARS_PER_PAGE = 75_000;
const PDF_TOKENS_PER_PAGE = 1_500;
const IMAGE_TOKENS = 1_100;
/** UTF-8 の日本語は 1 文字 3 バイトで、おおむね 1 文字 1 トークン。英文では多めの見積もりになる。 */
const TEXT_BYTES_PER_TOKEN = 3;

/** 「常に渡す」資料の合計がこの見積もりを超えるとき、画面で確認を求める既定値。 */
export const DEFAULT_PROJECT_CONTEXT_CONFIRM_TOKENS = 200_000;

export interface ProjectFileShape {
  type?: string | null;
  bytes?: number | null;
  /** アップロード時に抽出した文字数。抽出していなければ 0 か未設定。 */
  textLength?: number | null;
}

const normalizeType = (type?: string | null): string =>
  (type ?? '').split(';', 1)[0].trim().toLowerCase();

/** 中身を丸ごとモデルへ渡せるか。画像・PDF・テキストと、文字を抽出済みの文書が対象。 */
export function canProjectFileUseContext(file: ProjectFileShape): boolean {
  const type = normalizeType(file.type);
  return (
    CONTEXT_IMAGE_TYPES.test(type) ||
    type === 'application/pdf' ||
    isNativelyReadableText(type) ||
    (file.textLength ?? 0) > 0
  );
}

/**
 * エージェントが必要なときに読めるか。画像と PDF はページの画像としても読めるので、
 * 対象は「常に渡す」と同じになる。
 */
export const canProjectFileUseRead: (file: ProjectFileShape) => boolean = canProjectFileUseContext;

/** 画像として渡す形式か。画像は文書とは別の経路でアップロードする。 */
export function isProjectImage(type?: string | null): boolean {
  return CONTEXT_IMAGE_TYPES.test(normalizeType(type));
}

/**
 * ファイル選択の `accept`。ファイル検索で扱える形式に、検索はできないが渡せる画像を足す。
 * 形式を絞り込めないときは `undefined`（すべて選べるようにして、選んだあとで確かめる）。
 */
export function getProjectFileAccept(supportedMimeTypes?: RegexLike[]): string | undefined {
  const documents = getFileSearchAccept(supportedMimeTypes);
  if (documents == null) {
    return undefined;
  }
  const images = UPLOAD_IMAGE_TYPES.filter(
    (type) => supportedMimeTypes?.some((pattern) => pattern.test(type)) ?? true,
  );
  return [documents, ...images].join(',');
}

/** ファイル検索の索引に登録できるか。 */
export function canProjectFileUseSearch(file: Pick<ProjectFileShape, 'type'>): boolean {
  return canToolResourceConsume(EToolResources.file_search, normalizeType(file.type));
}

/** 保存されているモード。記録のないファイルは、モードができる前に追加された検索用のもの。 */
export function getProjectFileMode(
  project: {
    context_file_ids?: readonly string[] | null;
    read_file_ids?: readonly string[] | null;
  },
  fileId: string,
): TChatProjectFileMode {
  if (project.context_file_ids?.includes(fileId) === true) {
    return 'context';
  }
  return project.read_file_ids?.includes(fileId) === true ? 'read' : 'search';
}

/** プロジェクトの既定の渡し方。選んだことがなければ「必要なときに読む」。 */
export function getProjectDefaultFileMode(project: {
  default_file_mode?: TChatProjectFileMode | null;
}): TChatProjectFileMode {
  return project.default_file_mode ?? 'read';
}

/**
 * ファイルが選べるモードのうち、希望に合うもの。希望のモードを選べない形式なら `modes` の先頭にし、
 * どれも使えなければ `undefined` を返す。
 */
export function pickProjectFileMode(
  modes: readonly TChatProjectFileMode[],
  preferred: TChatProjectFileMode,
  searchAvailable = true,
): TChatProjectFileMode | undefined {
  const usable = searchAvailable ? modes : modes.filter((mode) => mode !== 'search');
  return usable.includes(preferred) ? preferred : usable[0];
}

/** モードと、いまファイル検索が使えるかから、実際の渡し方を決める。 */
export function resolveProjectFileDelivery(
  mode: TChatProjectFileMode,
  searchAvailable: boolean,
): TChatProjectFileDelivery {
  if (mode !== 'search') {
    return mode;
  }
  return searchAvailable ? 'search' : 'unused';
}

/** 「常に渡す」にしたとき、1 回の送信で使うトークン数の概算。 */
export function estimateProjectFileTokens(file: ProjectFileShape): number {
  const type = normalizeType(file.type);
  const bytes = Math.max(0, file.bytes ?? 0);
  if (CONTEXT_IMAGE_TYPES.test(type)) {
    return IMAGE_TOKENS;
  }
  if (type === 'application/pdf') {
    const base64Chars = Math.ceil((bytes * 4) / 3);
    const byPages =
      Math.max(1, Math.ceil(base64Chars / PDF_BASE64_CHARS_PER_PAGE)) * PDF_TOKENS_PER_PAGE;
    /* 文字だけの軽い PDF は容量が小さく、ページ数からの見積もりが少なく出る。抽出済みの文字数を下限にする。 */
    return Math.max(byPages, file.textLength ?? 0);
  }
  if ((file.textLength ?? 0) > 0) {
    return file.textLength as number;
  }
  return Math.ceil(bytes / TEXT_BYTES_PER_TOKEN);
}
