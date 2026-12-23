import { Providers } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import { FileSources, VisionModes, estimateProjectFileTokens } from 'librechat-data-provider';
import type { MessageContentComplex } from '@librechat/agents';
import type { ProjectContextEncoder, ProjectContextPart, WholeFile } from '../message';
import type { RunFileEncodingAgent } from '~/agents/files/encode';
import type { encodeAndFormatImages } from '~/files/encode/image';
import type { ServerRequest, StrategyFunctions } from '~/types';
import type { ProjectFileRecord } from '../resources';
import { createProjectContextReader, readWholeFile } from '../message';
import { encodeAndFormatDocuments } from '~/files/encode/document';
import { getSafeErrorMetadata } from '~/utils/errors';
import { countTokens } from '~/utils/tokenizer';
import { pdfPages } from '~/files/validation';

/**
 * 開いたファイルを、「常に渡す」と同じ形で丸ごと渡す。
 *
 * PDF と画像は原本のまま、文字のファイルは全文を渡す。どちらも利用者の添付ファイルと同じ部品になる。
 */

/** PDF 1 ページのトークン数。文字とページ画像の両方を読むモデルに合わせ、多めに見積もる。 */
const PDF_PAGE_TOKENS = 2_000;

/** ファイルを受け取るエージェント。 */
export interface WholeFileAgent extends RunFileEncodingAgent {
  maxContextTokens?: number;
}

/** エージェントごとに用意される、ツールの実行に使う情報。 */
export interface WholeFileContext {
  fileEncodingAgent?: WholeFileAgent;
}

type ImageParams = Parameters<typeof encodeAndFormatImages>;

export interface WholeFileDeps {
  encodeImages: (
    req: ImageParams[0],
    files: ImageParams[1],
    params: ImageParams[2],
    mode?: string,
  ) => ReturnType<typeof encodeAndFormatImages>;
  getStrategyFunctions: (source: string) => StrategyFunctions;
}

/** 1 回の応答のあいだに、丸ごと渡した量と、丸ごと渡せないと分かったファイル。 */
interface Usage {
  tokens: number;
  refused: Set<string>;
}

/** エージェントの情報は応答ごとに作り直されるので、一緒に消える。 */
const usages = new WeakMap<WholeFileAgent, Usage>();

function usageOf(agent: WholeFileAgent): Usage {
  const usage = usages.get(agent) ?? { tokens: 0, refused: new Set<string>() };
  usages.set(agent, usage);
  return usage;
}

function createEncoder(
  req: ServerRequest,
  {
    agent,
    readers,
    signal,
    encodeImages,
    getStrategyFunctions,
  }: WholeFileDeps & { agent: WholeFileAgent; readers: WholeFileAgent[]; signal?: AbortSignal },
): ProjectContextEncoder {
  const { provider, deliveryRouting, imageDetail } = agent;
  const { endpoint, useResponsesApi } = deliveryRouting;
  return async (file) => {
    if (file.type.startsWith('image/')) {
      const params = { provider, endpoint, imageDetail };
      const { image_urls } = await encodeImages(req, [file], params, VisionModes.agents);
      return image_urls as unknown as ProjectContextPart[];
    }
    const { documents } = await encodeAndFormatDocuments(
      req,
      [{ ...file, source: file.source ?? FileSources.local }],
      {
        provider: provider as Providers,
        endpoint,
        useResponsesApi,
        model: agent.model_parameters?.model ?? agent.model ?? undefined,
        /** 会話を引き継ぐほかのエージェントも、この部品を読む。 */
        recipients: readers.map((reader) => ({
          provider: reader.provider,
          endpoint: reader.deliveryRouting.endpoint,
          model_parameters: {
            model: reader.model_parameters?.model ?? reader.model,
            useResponsesApi: reader.deliveryRouting.useResponsesApi,
          },
        })),
        signal,
      },
      getStrategyFunctions,
    );
    return documents as unknown as ProjectContextPart[];
  };
}

/** 文字は実際に数える。PDF はページ数が分かればそこから、それ以外は形式と大きさから見積もる。 */
async function countFileTokens(
  file: ProjectFileRecord,
  { parts, text }: WholeFile,
): Promise<number> {
  if (text != null) {
    return countTokens(text);
  }
  const pages = parts.reduce(
    (sum, part) => sum + ((part as { [pdfPages]?: number })[pdfPages] ?? 0),
    0,
  );
  return pages > 0
    ? pages * PDF_PAGE_TOKENS
    : estimateProjectFileTokens({ type: file.type, bytes: file.bytes });
}

/**
 * 会話に加える部品を作る。丸ごと渡せなければ `null` を返し、呼び出し側がページに分けて読む。
 *
 * 丸ごと渡せないのは、プロバイダーが形式や大きさを受け付けないときと、1 回の応答で渡した合計が
 * 文脈長の `share` を超えるとき。
 */
export async function encloseFile({
  req,
  name,
  file,
  share,
  signal,
  context,
  contexts,
  ...deps
}: WholeFileDeps & {
  req: ServerRequest;
  /** 一覧での名前。 */
  name: string;
  file: ProjectFileRecord;
  share: number;
  signal?: AbortSignal;
  context?: WholeFileContext;
  contexts?: ReadonlyMap<string, WholeFileContext>;
}): Promise<{ content: MessageContentComplex[]; text?: string } | null> {
  const agent = context?.fileEncodingAgent;
  if (agent == null || share <= 0) {
    return null;
  }
  const usage = usageOf(agent);
  if (usage.refused.has(file.file_id)) {
    return null;
  }
  const readers = [...(contexts?.values() ?? [])].flatMap(({ fileEncodingAgent: reader }) =>
    reader != null && reader !== agent ? [reader] : [],
  );
  const whole = await readWholeFile(file, {
    encode: createEncoder(req, { ...deps, agent, readers, signal }),
    read: createProjectContextReader(req, deps.getStrategyFunctions),
  }).catch((error) => {
    if (signal?.aborted) {
      throw error;
    }
    logger.warn(
      `[projectFiles] Project file ${file.file_id} cannot be sent whole`,
      getSafeErrorMetadata(error),
    );
    return null;
  });
  const tokens = whole == null ? 0 : await countFileTokens(file, whole);
  const limit = (agent.maxContextTokens ?? Infinity) * share;
  if (whole == null || usage.tokens + tokens > limit) {
    usage.refused.add(file.file_id);
    return null;
  }
  usage.tokens += tokens;
  const label = `[Project file: ${JSON.stringify(name)}]`;
  const { parts, text } = whole;
  const content =
    text == null
      ? [{ type: 'text', text: label }, ...parts]
      : [{ type: 'text', text: `${label}\n${text}` }];
  return { content: content as MessageContentComplex[], text };
}
