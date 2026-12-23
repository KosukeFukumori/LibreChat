import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { projectFileReadSchema } from 'librechat-data-provider';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import type { TProjectFileReadLimits } from 'librechat-data-provider';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type { FilePage, FileReadErrorCode, FileReadResult } from './pages';
import type { WholeFileContext, WholeFileDeps } from './whole';
import type { AgentProjectContextRequest } from '../context';
import type { GetProjectFiles } from '../resources';
import type { CatalogEntry } from './catalog';
import type { ServerRequest } from '~/types';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { isContentFilterError } from '~/middleware/contentFilter';
import { findCatalogEntry, loadProjectCatalog } from './catalog';
import { createProjectContextReader, getKind } from '../message';
import { MODEL_ONLY_ARTIFACT_KEY } from '~/agents/tools';
import { getMessageFilterPii } from '~/agents/policy';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createEnclosure } from '~/agents/enclosure';
import { getChatProjectTenantId } from '../context';
import { toToolParameters } from '~/tools/schema';
import { READ_PROJECT_FILE } from './name';
import { readProjectFile } from './pages';
import { encloseFile } from './whole';

/** 引数で指定がないときに読むページ数。 */
const DEFAULT_PAGES = 5;

const baseSchema = z.object({
  file: z
    .string()
    .min(1)
    .describe('File name, exactly as it appears in the list of project files.'),
  page: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'First page to read, from 1. Used only for a file that cannot be attached whole, which the result says. Defaults to 1.',
    ),
  count: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      `How many pages to read from a file that cannot be attached whole. Defaults to ${DEFAULT_PAGES}. Fewer may be returned; the result says where to go on.`,
    ),
});

const visualSchema = baseSchema.extend({
  images: z
    .boolean()
    .optional()
    .describe(
      'For a file that cannot be attached whole: set to true to also get every page as a picture. Use it when layout, tables, charts, drawings, stamps or handwriting matter.',
    ),
});

type ReadArgs = z.output<typeof visualSchema>;

const COMMON_DESCRIPTION =
  'Opens one of the project files listed in your instructions. The whole file is attached to the conversation right after the result, and stays there for this reply only. A file that cannot be attached whole, for example because it is too large, is returned by page instead, and the result says so. Text documents are then divided into pages of about 4,000 characters: read only the pages you need, starting with the first ones (often a table of contents).';

const definitionOf = (description: string, schema: z.ZodObject): LCTool => ({
  name: READ_PROJECT_FILE,
  description,
  parameters: toToolParameters(schema) as LCTool['parameters'],
  /** 画像を返せるのは、モデルが直接呼んだときだけ。 */
  allowed_callers: ['direct'],
  responseFormat: 'content_and_artifact',
});

const SPECS = {
  visual: {
    schema: visualSchema,
    definition: definitionOf(
      `${COMMON_DESCRIPTION} Scanned pages come back as pictures. Those can be seen only in the step right after this call, so write down what you need from them, or read the page again later.`,
      visualSchema,
    ),
  },
  text: {
    schema: baseSchema,
    definition: definitionOf(
      `${COMMON_DESCRIPTION} Only text can be returned, so PDFs always come by page, and scanned pages and image files cannot be read.`,
      baseSchema,
    ),
  },
} as const;

/** 一覧をシステム指示に入れるエージェントに、読むツールを足す。同じ名前のツールがあれば足さない。 */
export function registerProjectFileTool({
  toolRegistry = new Map(),
  toolDefinitions = [],
  vision,
}: {
  toolRegistry?: LCToolRegistry;
  toolDefinitions?: LCTool[];
  /** モデルが画像を受け付けないと宣言されていれば `false`。 */
  vision?: boolean;
}): { toolRegistry: LCToolRegistry; toolDefinitions: LCTool[]; registered: boolean } {
  if (
    toolRegistry.has(READ_PROJECT_FILE) ||
    toolDefinitions.some(({ name }) => name === READ_PROJECT_FILE)
  ) {
    return { toolRegistry, toolDefinitions, registered: false };
  }
  const { definition } = vision === false ? SPECS.text : SPECS.visual;
  toolRegistry.set(READ_PROJECT_FILE, definition);
  return { toolRegistry, toolDefinitions: [...toolDefinitions, definition], registered: true };
}

const FAILURES: Record<FileReadErrorCode, string> = {
  password: 'The file is protected with a password and cannot be opened.',
  range: 'There is no such page.',
  limit:
    'The page is too heavy to read within the server limits. Try another page, or tell the user.',
  too_large: 'The file is too large to open.',
  no_images: 'This is an image, and the current model cannot see images.',
  unreadable: 'The file could not be read. It may be damaged or no longer stored.',
};

function describeFailure(
  name: string,
  { code, total }: { code: FileReadErrorCode; total?: number },
) {
  const pages = total != null ? ` It has ${total} page${total === 1 ? '' : 's'}.` : '';
  return `${JSON.stringify(name)}: ${FAILURES[code]}${pages}`;
}

function describePage(page: FilePage, kind: 'pdf' | 'text' | 'image', visual: boolean): string {
  const notes: string[] = [];
  if (page.image) {
    notes.push(page.text ? '[Also attached as a picture]' : '[Attached as a picture]');
  } else if (page.failed) {
    notes.push('[This page could not be turned into a picture]');
  } else if (page.figures) {
    notes.push(
      visual
        ? '[Contains a picture that is not shown; read this page with images: true to see it]'
        : '[Contains a picture that cannot be shown]',
    );
  }
  const heading = kind === 'image' ? '' : `--- Page ${page.page} ---\n`;
  return heading + [page.text, ...notes].filter(Boolean).join('\n');
}

/** 1 ページだけで上限を超えることがあるので、文字は最後にもう一度切る。 */
function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n[Cut off: this page is longer than can be returned at once]`;
}

function formatReading(
  name: string,
  result: Extract<FileReadResult, { ok: true }>,
  { maxChars, visual }: { maxChars: number; visual: boolean },
): string {
  const { kind, pages, total, next } = result;
  const last = pages[pages.length - 1].page;
  const range = pages.length === 1 ? `page ${last}` : `pages ${pages[0].page}-${last}`;
  const heading =
    kind === 'image' ? JSON.stringify(name) : `${JSON.stringify(name)}, ${range} of ${total}`;
  const body = pages.map((page) => describePage(page, kind, visual)).join('\n\n');
  return [
    heading,
    clip(body, maxChars),
    ...(next != null ? [`[More follows: read on from page ${next}]`] : []),
  ].join('\n\n');
}

type ReadOutput = [string, Record<string, unknown> | undefined];

/** 文字だけの結果。SDK は、画像がなくても 2 つ組を求める。 */
const plain = (text: string): ReadOutput => [text, undefined];

export interface ProjectFileToolDeps extends WholeFileDeps {
  getProjectFiles: GetProjectFiles;
}

/** ツールを呼んだエージェントと、同じ会話のほかのエージェント。 */
interface ToolContexts {
  context?: WholeFileContext;
  contexts?: ReadonlyMap<string, WholeFileContext>;
}

type ToolRequest = ServerRequest & AgentProjectContextRequest;

async function run(
  args: ReadArgs,
  {
    req,
    visual,
    limits,
    signal,
    context,
    contexts,
    encodeImages,
    getProjectFiles,
    getStrategyFunctions,
  }: ProjectFileToolDeps &
    ToolContexts & {
      req: ToolRequest;
      visual: boolean;
      limits: TProjectFileReadLimits;
      signal?: AbortSignal;
    },
): Promise<ReadOutput> {
  const config: AppConfig | undefined = req.config;
  const entries: CatalogEntry[] = await loadProjectCatalog({
    context: req.chatProjectContext,
    tenantId: getChatProjectTenantId(req),
    getProjectFiles,
    filters: config?.filters,
  });
  const entry = findCatalogEntry(entries, args.file);
  if (!entry) {
    const names = entries.map(({ name }) => JSON.stringify(name)).join(', ');
    return plain(
      names
        ? `There is no project file named ${JSON.stringify(args.file)}. Available: ${names}`
        : 'There are no project files to open.',
    );
  }

  /** 一覧の問い合わせは本文を含まないので、開く 1 件だけを本文つきで読み直す。 */
  const refs = req.chatProjectContext?.files.filter(
    ({ file_id }) => file_id === entry.file.file_id,
  );
  const [file] =
    (await getProjectFiles({
      files: refs ?? [],
      tenantId: getChatProjectTenantId(req),
      includeContent: true,
      includeUnindexed: true,
    })) ?? [];
  if (!file) {
    return plain(describeFailure(entry.name, { code: 'unreadable' }));
  }

  const { file_id, filename, type } = file;
  const assertAllowed = (content?: string | null) =>
    assertModelBoundContent({
      filters: config?.filters,
      legacyPii: getMessageFilterPii(config),
      files: [{ file_id, filename, type, text: content }],
    });

  /** 画像を見られないモデルには、PDF と画像の原本を渡しても読めない。 */
  const readable = visual || getKind(file) === 'text';
  const whole = readable
    ? await encloseFile({
        req,
        file,
        signal,
        context,
        contexts,
        encodeImages,
        getStrategyFunctions,
        name: entry.name,
        share: limits.wholeShare,
      })
    : null;
  if (whole) {
    assertAllowed(whole.text ?? file.text ?? null);
    return [
      `${JSON.stringify(entry.name)} is attached whole right after this result. It stays there for this reply only; open it again if you need it in a later one.`,
      createEnclosure(whole.content),
    ];
  }

  let images: 'auto' | 'always' | 'never' = visual ? 'auto' : 'never';
  if (visual && args.images === true) {
    images = 'always';
  }
  const result = await readProjectFile({
    file,
    read: createProjectContextReader(req, getStrategyFunctions),
    start: args.page ?? 1,
    count: Math.min(args.count ?? DEFAULT_PAGES, limits.maxPages),
    images,
    limits,
    signal,
  });
  if (!result.ok) {
    return plain(describeFailure(entry.name, result.error));
  }
  assertAllowed(result.pages.map((page) => page.text).join('\n'));

  const reading = formatReading(entry.name, result, { maxChars: limits.maxChars, visual });
  const text = `[This file cannot be attached whole, so its contents follow by page]\n${reading}`;
  const pictures = result.pages.flatMap(({ image }) => (image ? [image] : []));
  if (pictures.length === 0) {
    return plain(text);
  }
  return [
    text,
    {
      [MODEL_ONLY_ARTIFACT_KEY]: true,
      content: pictures.map((image) => ({
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${image}` },
      })),
    },
  ];
}

/**
 * ツールの読み込み側に渡す入口。実行時の登録簿にあるのがこのツールでなければ `null` を返す。
 * 読めるのは、このターンのプロジェクトで「必要なときに読む」にしたファイルだけ。
 */
export function createProjectFileToolResolver(deps: ProjectFileToolDeps): (
  params: ToolContexts & {
    tool: string;
    req?: ToolRequest;
    toolRegistry?: LCToolRegistry;
  },
) => (() => Promise<StructuredToolInterface | null>) | null {
  return ({ tool: name, req, toolRegistry, context, contexts }) => {
    const offered = name === READ_PROJECT_FILE ? toolRegistry?.get(name) : undefined;
    const spec = Object.values(SPECS).find(
      ({ definition }) => definition.description === offered?.description,
    );
    if (!spec) {
      return null;
    }
    return async () => {
      if (!req?.user?.id || !req.chatProjectContext?.read_file_ids?.length) {
        return null;
      }
      const limits = projectFileReadSchema.parse(req.config?.projects?.files?.read ?? {});
      return tool(
        async (args: ReadArgs, runtime?: { signal?: unknown }): Promise<ReadOutput> => {
          const signal = runtime?.signal instanceof AbortSignal ? runtime.signal : undefined;
          try {
            const visual = spec === SPECS.visual;
            return await run(args, { ...deps, context, contexts, req, visual, limits, signal });
          } catch (error) {
            if (signal?.aborted) {
              throw error;
            }
            if (isContentFilterError(error)) {
              return plain("The content of this file is withheld by the server's content policy.");
            }
            logger.error(
              '[projectFiles] Failed to read a project file',
              getSafeErrorMetadata(error),
            );
            return plain('The file could not be read because of a server error. Try again later.');
          }
        },
        {
          name: READ_PROJECT_FILE,
          description: spec.definition.description,
          schema: spec.schema,
          responseFormat: 'content_and_artifact',
        },
      );
    };
  };
}
