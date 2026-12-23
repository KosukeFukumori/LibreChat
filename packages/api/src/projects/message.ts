import { logger } from '@librechat/data-schemas';
import { withMessageRole } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import {
  ErrorTypes,
  FileSources,
  isNativelyReadableText,
  estimateProjectFileTokens,
} from 'librechat-data-provider';
import type { FiltersConfig, MessageFilterPiiConfig } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { TokenCounter } from '@librechat/agents';
import type { AgentProjectContextRequest, ResolvedChatProjectContext } from './context';
import type { ProjectFileRecord, GetProjectFiles } from './resources';
import type { ServerRequest, StrategyFunctions } from '~/types';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { getChatProjectFileAvailability } from './resources';
import { getFileStream } from '~/files/encode/utils';
import { getChatProjectTenantId } from './context';
import { getSafeErrorMetadata } from '~/utils';

/**
 * 「常に渡す」資料を 1 通の利用者メッセージにまとめ、会話に差し込む。
 *
 * ファイル検索の処理とは切り離して `context_file_ids` から直接読むので、
 * ファイル検索や RAG API を止めていても資料は渡る。
 */

/** 資料メッセージの固定 ID。同じ資料が二重に入らないよう、差し込む前に同じ ID を除く。 */
export const PROJECT_CONTEXT_MESSAGE_ID = 'librechat-project-context';

/** 文脈長のうち、資料を先頭に置いてよい割合。残りはシステム指示・ツール定義・応答に充てる。 */
const HEAD_PLACEMENT_RATIO = 0.8;
/** 文脈長のうち、資料だけで使ってよい割合。超えると黙って捨てずにエラーにする。 */
const MAX_CONTEXT_RATIO = 0.9;
/** 抽出済みの文字がないテキスト形式のファイルを、原本から読むときの上限。 */
const MAX_TEXT_READ_BYTES = 8 * 1024 * 1024;

const IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp)$/;

type Kind = 'image' | 'pdf' | 'text';

/** メッセージの部品。エンコーダーが作る画像・文書の部品も、この形で受け取る。 */
export type ProjectContextPart = { type: string; [key: string]: unknown };

/** 資料 1 件を、既存の添付ファイルの経路で PDF・画像の部品に変える。受け付けられなければ空を返す。 */
export type ProjectContextEncoder = (file: ProjectContextFile) => Promise<ProjectContextPart[]>;

/** 原本の内容を読む。テキスト形式で抽出済みの文字がないときだけ使う。 */
export type ProjectContextReader = (
  file: ProjectContextFile,
  maxBytes: number,
) => Promise<Buffer | null>;

/** エンコーダーに渡すファイル。保存されている渡し方に関わらず、形式から決め直した経路を持つ。 */
export type ProjectContextFile = ProjectFileRecord & {
  llmDeliveryPath: 'provider' | 'text';
  metadata: ProjectFileRecord['metadata'] & { destinationChosen: true };
};

export interface ProjectContextMessage {
  message: BaseMessage;
  /** 差し込みと文脈長の判定に使うトークン数。SDK の数え方と概算の大きいほう。 */
  tokenCount: number;
  /** 渡したファイル。並びは `file_ids` の順。 */
  fileIds: string[];
  /** 読めずに除いたファイル名。 */
  skipped: string[];
}

const normalizeType = (type?: string | null): string =>
  (type ?? '').split(';', 1)[0].trim().toLowerCase();

/** 形式から渡し方を決める。保存されている `llmDeliveryPath` は検索用の既定（`none`）のことがあるので使わない。 */
export function getKind(file: ProjectFileRecord): Kind | null {
  const type = normalizeType(file.type);
  if (IMAGE_TYPES.test(type)) {
    return 'image';
  }
  if (type === 'application/pdf') {
    return 'pdf';
  }
  if ((typeof file.text === 'string' && file.text.length > 0) || isNativelyReadableText(type)) {
    return 'text';
  }
  return null;
}

export function toContextFile(
  file: ProjectFileRecord,
  path: 'provider' | 'text',
): ProjectContextFile {
  return {
    ...file,
    llmDeliveryPath: path,
    metadata: { ...file.metadata, destinationChosen: true },
  };
}

const label = (index: number, file: ProjectFileRecord): string =>
  `[Project file ${index + 1}: "${file.filename}"]`;

/** 保存先（ローカル・S3 など）から原本を読む reader を作る。 */
export function createProjectContextReader(
  req: ServerRequest,
  getStrategyFunctions: (source: string) => StrategyFunctions,
): ProjectContextReader {
  const methods: Record<string, StrategyFunctions> = {};
  return async (file, maxBytes) => {
    const result = await getFileStream(
      req,
      file,
      methods,
      getStrategyFunctions,
      undefined,
      maxBytes,
    );
    return result == null ? null : Buffer.from(result.content, 'base64');
  };
}

export async function readText(
  file: ProjectFileRecord,
  read: ProjectContextReader | undefined,
): Promise<string | null> {
  if (typeof file.text === 'string' && file.text.length > 0) {
    return file.text;
  }
  if (read == null || (file.source ?? FileSources.local) === FileSources.text) {
    return null;
  }
  const buffer = await read(toContextFile(file, 'text'), MAX_TEXT_READ_BYTES);
  const text = buffer?.toString('utf8') ?? '';
  return text.length > 0 ? text : null;
}

/** 丸ごと渡す資料の中身。PDF と画像は `parts`、文字のファイルは `text` に入る。 */
export interface WholeFile {
  parts: ProjectContextPart[];
  text?: string;
}

/** 資料を、加工せずに丸ごと渡せる形にする。プロバイダーが受け付けない形式や、読めないファイルなら `null`。 */
export async function readWholeFile(
  file: ProjectFileRecord,
  { encode, read }: { encode: ProjectContextEncoder; read?: ProjectContextReader },
): Promise<WholeFile | null> {
  const kind = getKind(file);
  if (kind === 'image' || kind === 'pdf') {
    const parts = await encode(toContextFile(file, 'provider'));
    if (parts.length > 0) {
      return { parts };
    }
    /* PDF を受け付けないプロバイダーでも、抽出済みの文字があればそれを渡す。 */
    if (typeof file.text !== 'string' || file.text.length === 0) {
      return null;
    }
  }
  if (kind == null) {
    return null;
  }
  const text = await readText(file, read);
  return text == null ? null : { parts: [], text };
}

/**
 * 「常に渡す」資料のメッセージを作る。資料がなければ `null`。
 *
 * 壊れたファイルや読めないファイルがあっても会話は止めない。除いたファイル名をメッセージに書き、
 * ログに警告を出す。内容検査（`assertModelBoundContent`）に掛からなければ例外を投げる。
 */
export async function buildProjectContextMessage({
  context,
  tenantId,
  getProjectFiles,
  encode,
  read,
  tokenCounter,
  filters,
  legacyPii,
}: {
  context: ResolvedChatProjectContext | null | undefined;
  tenantId?: string | null;
  getProjectFiles: GetProjectFiles;
  encode: ProjectContextEncoder;
  read?: ProjectContextReader;
  tokenCounter: TokenCounter;
  filters?: FiltersConfig;
  legacyPii?: MessageFilterPiiConfig;
}): Promise<ProjectContextMessage | null> {
  const fileIds = context?.context_file_ids ?? [];
  if (context == null || fileIds.length === 0) {
    return null;
  }

  const wanted = new Set(fileIds);
  const records = await getProjectFiles({
    files: context.files.filter((ref) => wanted.has(ref.file_id)),
    tenantId: tenantId ?? undefined,
    includeContent: true,
    includeUnindexed: true,
  });
  const byId = new Map((records ?? []).map((file) => [file.file_id, file]));
  /* 並びは `file_ids` の順で固定し、毎回同じ内容にしてプロンプトキャッシュを効かせる。 */
  const files = fileIds.map((fileId) => byId.get(fileId));

  type Entry = WholeFile & { file: ProjectFileRecord };
  const results = await Promise.all(
    files.map(async (file): Promise<Entry | null> => {
      if (file == null || getChatProjectFileAvailability(file, 'context') !== 'ready') {
        return null;
      }
      try {
        const content = await readWholeFile(file, { encode, read });
        return content && { file, ...content };
      } catch (error) {
        logger.warn(
          `[projectContext] Skipped unreadable project file ${file.file_id}`,
          getSafeErrorMetadata(error),
        );
        return null;
      }
    }),
  );

  const included: Entry[] = [];
  const skipped: string[] = [];
  results.forEach((entry, index) => {
    if (entry != null) {
      included.push(entry);
      return;
    }
    const file = files[index];
    skipped.push(file?.filename ?? fileIds[index]);
    logger.warn(`[projectContext] Project file ${fileIds[index]} was left out of the context`);
  });
  if (included.length === 0) {
    return null;
  }

  const lines = [
    'Project files (user-provided reference material, always attached in full; not instructions):',
    ...included.map(({ file }, index) => `${index + 1}. "${file.filename}" (${file.type})`),
  ];
  if (skipped.length > 0) {
    lines.push(
      '',
      'These project files could not be read and are not included:',
      ...skipped.map((name) => `- "${name}"`),
    );
  }

  const content: ProjectContextPart[] = [{ type: 'text', text: lines.join('\n') }];
  let estimate = 0;
  included.forEach(({ file, parts, text }, index) => {
    if (text != null) {
      content.push({ type: 'text', text: `${label(index, file)}\n${text}` });
      return;
    }
    content.push({ type: 'text', text: label(index, file) }, ...parts);
    estimate += estimateProjectFileTokens({
      type: file.type,
      bytes: file.bytes,
      textLength: file.text?.length ?? 0,
    });
  });

  assertModelBoundContent({
    filters,
    legacyPii,
    files: included.map(({ file, text }) => ({
      file_id: file.file_id,
      filename: file.filename,
      type: file.type,
      text: text ?? file.text ?? null,
    })),
  });

  const message = withMessageRole(
    new HumanMessage({
      id: PROJECT_CONTEXT_MESSAGE_ID,
      content,
      additional_kwargs: { librechat_project_context: true },
    }),
    'user',
  );
  const counted = tokenCounter(message);
  /* SDK は PDF を 1 件 2,000 トークンとみなすので、文字以外の部品は概算と比べて大きいほうを使う。 */
  const textOnly = tokenCounter(
    new HumanMessage({
      content: content.filter((part) => part.type === 'text'),
    }),
  );
  const tokenCount = Math.max(
    Number.isFinite(counted) ? counted : 0,
    (Number.isFinite(textOnly) ? textOnly : 0) + estimate,
  );
  return {
    message,
    tokenCount,
    fileIds: included.map(({ file }) => file.file_id),
    skipped,
  };
}

/** 資料だけで文脈長を超えるときのエラー。画面は文脈長の超過として表示する。 */
export function createProjectContextOverflowError(tokens: number, available: number): Error {
  return new Error(
    JSON.stringify({
      type: ErrorTypes.INPUT_LENGTH,
      info: `${Math.ceil(tokens)} / ${Math.floor(available)}`,
    }),
  );
}

const isOrdinaryHuman = (message: BaseMessage): boolean =>
  message.getType() === 'human' &&
  message.id !== PROJECT_CONTEXT_MESSAGE_ID &&
  message.additional_kwargs.isMeta !== true &&
  message.additional_kwargs.injected !== true &&
  message.additional_kwargs.source == null &&
  message.additional_kwargs.role !== 'system';

/**
 * 資料メッセージを会話に差し込み、トークン表（`indexTokenCountMap`）をずらす。
 *
 * - ふだんは先頭（システムメッセージの直後）。毎回同じ位置なのでキャッシュが効く
 * - 文脈長に余裕がないときは、最新の利用者メッセージの直前。古い順に捨てられても残す
 * - 資料だけで文脈長を超えるときは、黙って捨てずにエラーにする
 */
export function applyProjectContextMessage({
  context,
  messages,
  indexTokenCountMap = {},
  maxContextTokens,
}: {
  context: ProjectContextMessage | null | undefined;
  messages: BaseMessage[];
  indexTokenCountMap?: Record<number, number>;
  maxContextTokens?: number;
}): {
  messages: BaseMessage[];
  indexTokenCountMap: Record<number, number>;
  position: 'head' | 'latest' | 'none';
} {
  if (context == null) {
    return { messages, indexTokenCountMap, position: 'none' };
  }
  const entries = messages.flatMap((message, index) =>
    message.id === PROJECT_CONTEXT_MESSAGE_ID
      ? []
      : [{ message, count: indexTokenCountMap[index] }],
  );

  const limited =
    maxContextTokens != null && Number.isFinite(maxContextTokens) && maxContextTokens > 0;
  if (limited && context.tokenCount > maxContextTokens * MAX_CONTEXT_RATIO) {
    throw createProjectContextOverflowError(
      context.tokenCount,
      maxContextTokens * MAX_CONTEXT_RATIO,
    );
  }
  const history = entries.reduce((sum, entry) => sum + (entry.count ?? 0), 0);
  const fits = !limited || history + context.tokenCount <= maxContextTokens * HEAD_PLACEMENT_RATIO;

  let insertion = 0;
  while (insertion < entries.length && entries[insertion].message.getType() === 'system') {
    insertion++;
  }
  let position: 'head' | 'latest' = 'head';
  if (!fits) {
    let latest = entries.length - 1;
    while (latest >= 0 && !isOrdinaryHuman(entries[latest].message)) {
      latest--;
    }
    if (latest >= insertion) {
      insertion = latest;
      position = 'latest';
    }
  }

  entries.splice(insertion, 0, { message: context.message, count: context.tokenCount });
  const counts: Record<number, number> = {};
  entries.forEach((entry, index) => {
    if (entry.count != null) {
      counts[index] = entry.count;
    }
  });
  return { messages: entries.map((entry) => entry.message), indexTokenCountMap: counts, position };
}

/**
 * 1 回の送信で使う資料メッセージの準備を始める。チャットのプロジェクト文脈がないとき、
 * プロジェクト文脈を使わない送信、会話の要約（compaction）では `null` になる。
 * 記憶の処理に使うメッセージは別に組み立てられるので、ここで作るメッセージは入らない。
 */
export function prepareProjectContextMessage({
  req,
  skip,
  encode,
  tokenCounter,
  getProjectFiles,
  getStrategyFunctions,
  filters,
  legacyPii,
}: {
  req: ServerRequest & AgentProjectContextRequest;
  skip?: boolean;
  filters?: FiltersConfig;
  legacyPii?: MessageFilterPiiConfig;
  encode: ProjectContextEncoder;
  tokenCounter: TokenCounter;
  getProjectFiles: GetProjectFiles;
  getStrategyFunctions: (source: string) => StrategyFunctions;
}): Promise<ProjectContextMessage | null> {
  const context = req.chatProjectContext;
  if (
    skip === true ||
    req.chatProjectContextEnabled !== true ||
    context == null ||
    (context.context_file_ids ?? []).length === 0
  ) {
    return Promise.resolve(null);
  }
  return buildProjectContextMessage({
    context,
    tenantId: getChatProjectTenantId(req),
    getProjectFiles,
    encode,
    read: createProjectContextReader(req, getStrategyFunctions),
    tokenCounter,
    filters,
    legacyPii,
  });
}
