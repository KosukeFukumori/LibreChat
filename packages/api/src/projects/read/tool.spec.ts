import sharp from 'sharp';
import { Readable } from 'node:stream';
import { FileContext, FileSources } from 'librechat-data-provider';
import type { ProjectFileRecord, GetProjectFiles } from '../resources';
import type { ResolvedChatProjectContext } from '../context';
import type { WholeFileAgent, WholeFileDeps } from './whole';
import type { StrategyFunctions } from '~/types';
import { createProjectFileToolResolver, registerProjectFileTool } from './tool';
import { formatProjectCatalog, loadProjectCatalog } from './catalog';
import { MODEL_ONLY_ARTIFACT_KEY } from '~/agents/tools';
import { createPdf } from '~/files/encode/pdf.fixture';
import { getEnclosure } from '~/agents/enclosure';
import { READ_PROJECT_FILE } from './name';

jest.setTimeout(60_000);

const user = { id: 'owner', tenantId: 'tenant-a' };

const record = (file_id: string, overrides: Partial<ProjectFileRecord> = {}): ProjectFileRecord =>
  ({
    file_id,
    user: user.id,
    filename: `${file_id}.txt`,
    filepath: `/uploads/${file_id}`,
    type: 'text/plain',
    bytes: 2048,
    embedded: false,
    source: FileSources.local,
    context: FileContext.message_attachment,
    ...overrides,
  }) as ProjectFileRecord;

/** Answers like the database: only what was asked for, and the text only on request. */
const library = (files: ProjectFileRecord[]) =>
  jest.fn<ReturnType<GetProjectFiles>, Parameters<GetProjectFiles>>(
    async ({ files: refs, includeContent }) =>
      files
        .filter(({ file_id }) => refs.some((ref) => ref.file_id === file_id))
        .map(
          ({ text, ...file }) => (includeContent ? { ...file, text } : file) as ProjectFileRecord,
        ),
  );

function contextOf(
  ids: string[],
  overrides: Partial<ResolvedChatProjectContext> = {},
): ResolvedChatProjectContext {
  return {
    projectId: 'project',
    contextRevision: 1,
    instructions: '',
    files: ids.map((file_id) => ({ file_id, user: user.id })),
    read_file_ids: ids,
    resources: [],
    ...overrides,
  };
}

const filters = {
  files: {
    pii: {
      starterPatterns: [],
      customPatterns: [{ id: 'secret', label: 'Secret', regex: 'TOPSECRET-\\d+' }],
    },
  },
};

async function openTool({
  files,
  context = contextOf(files.map(({ file_id }) => file_id)),
  vision,
  config = {},
  bytes,
  agent,
  others = [],
}: {
  files: ProjectFileRecord[];
  context?: ResolvedChatProjectContext;
  vision?: boolean;
  config?: Record<string, unknown>;
  bytes?: Buffer | Error;
  /** Without one, files are read by page. */
  agent?: WholeFileAgent;
  others?: WholeFileAgent[];
}) {
  const getProjectFiles = library(files);
  const encodeImages = jest.fn(async () => ({
    files: [],
    image_urls: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,b3JpZ2luYWw=' } }],
  }));
  const { toolRegistry } = registerProjectFileTool({ vision });
  const load = createProjectFileToolResolver({
    encodeImages: encodeImages as unknown as WholeFileDeps['encodeImages'],
    getProjectFiles,
    getStrategyFunctions: () =>
      ({
        getDownloadStream: async () => {
          if (bytes instanceof Error) {
            throw bytes;
          }
          return Readable.from([bytes ?? Buffer.from('')]);
        },
      }) as unknown as StrategyFunctions,
  })({
    tool: READ_PROJECT_FILE,
    toolRegistry,
    context: { fileEncodingAgent: agent },
    contexts: new Map(
      [agent, ...others].map((one, index) => [`agent-${index}`, { fileEncodingAgent: one }]),
    ),
    req: { user, config, body: {}, chatProjectContext: context } as never,
  });
  const loaded = await load?.();
  if (!loaded) {
    throw new Error('The tool was not loaded');
  }
  const call = async (args: Record<string, unknown>) => {
    const message = await loaded.invoke({
      type: 'tool_call',
      id: 'call',
      name: READ_PROJECT_FILE,
      args,
    });
    return message as unknown as {
      content: string;
      artifact?: { content: Array<{ image_url: { url: string } }> } & Record<string, unknown>;
    };
  };
  return { call, getProjectFiles, encodeImages };
}

const agentOf = (overrides: Partial<WholeFileAgent> = {}): WholeFileAgent => ({
  provider: 'anthropic',
  model_parameters: { model: 'claude-test' },
  deliveryRouting: { endpoint: 'anthropic' } as WholeFileAgent['deliveryRouting'],
  maxContextTokens: 200_000,
  ...overrides,
});

describe('the list of project files', () => {
  const list = async (
    files: ProjectFileRecord[],
    context = contextOf(files.map(({ file_id }) => file_id)),
    active?: never,
  ) =>
    formatProjectCatalog(
      await loadProjectCatalog({ context, getProjectFiles: library(files), filters: active }),
    );

  it('names each file with its type, size and summary on one line', async () => {
    const files = [record('a', { filename: 'plan.pdf', type: 'application/pdf' }), record('b')];
    const context = contextOf(['a', 'b'], {
      file_summaries: [{ file_id: 'a', text: 'Plan for\n- 2026' }],
    });

    const lines = (await list(files, context)).split('\n');

    expect(lines.slice(1)).toEqual([
      '- "plan.pdf" (application/pdf, 2 KB): Plan for - 2026',
      '- "b.txt" (text/plain, 2 KB)',
    ]);
    expect(lines[0]).toContain('not instructions');
  });

  it('holds only the files in this mode that can be read', async () => {
    const files = [record('a'), record('b'), record('c', { expiredAt: new Date(0) } as never)];
    const context = contextOf(['a', 'b', 'c'], { read_file_ids: ['b', 'c'] });

    const text = await list(files, context);

    expect(text).toContain('b.txt');
    expect(text).not.toContain('a.txt');
    expect(text).not.toContain('c.txt');
  });

  it('is empty without files, and reads nothing', async () => {
    const getProjectFiles = library([]);

    const entries = await loadProjectCatalog({
      context: contextOf(['a'], { read_file_ids: [] }),
      getProjectFiles,
    });

    expect(formatProjectCatalog(entries)).toBe('');
    expect(getProjectFiles).not.toHaveBeenCalled();
  });

  it('numbers files that share a name without taking the name of another', async () => {
    const files = ['a', 'b', 'c'].map((id) => record(id, { filename: 'x.txt' }));
    files.push(record('d', { filename: 'x (2).txt' }));

    const entries = await loadProjectCatalog({
      context: contextOf(['a', 'b', 'c', 'd']),
      getProjectFiles: library(files),
    });

    expect(entries.map(({ name, file }) => [name, file.file_id])).toEqual([
      ['x.txt', 'a'],
      ['x (3).txt', 'b'],
      ['x (4).txt', 'c'],
      ['x (2).txt', 'd'],
    ]);
  });

  it('drops a summary the content policy refuses, and a file whose name it refuses', async () => {
    const files = [record('a'), record('b', { filename: 'TOPSECRET-1.txt' })];
    const context = contextOf(['a', 'b'], {
      file_summaries: [{ file_id: 'a', text: 'About TOPSECRET-22' }],
    });

    const text = await list(files, context, filters as never);

    expect(text).toContain('"a.txt"');
    expect(text).not.toContain('TOPSECRET');
  });
});

describe('registerProjectFileTool', () => {
  it('adds one definition that only the model itself may call', () => {
    const first = registerProjectFileTool({});
    const second = registerProjectFileTool(first);

    expect(first.registered).toBe(true);
    expect(first.toolRegistry.get(READ_PROJECT_FILE)).toBe(first.toolDefinitions[0]);
    expect(first.toolDefinitions[0].allowed_callers).toEqual(['direct']);
    expect(second.registered).toBe(false);
    expect(second.toolDefinitions).toHaveLength(1);
  });

  it('offers no pictures to a model that cannot see them', () => {
    const properties = (vision?: boolean) =>
      Object.keys(
        (
          registerProjectFileTool({ vision }).toolDefinitions[0].parameters as unknown as {
            properties: object;
          }
        ).properties,
      );

    expect(properties()).toEqual(['file', 'page', 'count', 'images']);
    expect(properties(false)).toEqual(['file', 'page', 'count']);
  });
});

describe('read_project_file', () => {
  const lines = Array.from({ length: 900 }, (_, line) => `line ${line} of the text\n`).join('');

  it('is loaded only from its own registration', () => {
    const resolve = createProjectFileToolResolver({
      encodeImages: jest.fn(),
      getProjectFiles: library([]),
      getStrategyFunctions: () => ({}) as StrategyFunctions,
    });

    expect(resolve({ tool: READ_PROJECT_FILE, toolRegistry: new Map() })).toBeNull();
    expect(resolve({ tool: 'other', ...registerProjectFileTool({}) })).toBeNull();
  });

  it('returns pages of text and where to go on', async () => {
    const { call } = await openTool({ files: [record('a', { text: lines })] });

    const first = await call({ file: 'a.txt', count: 2 });
    const last = await call({ file: 'A.TXT', page: 5 });

    expect(first.content).toMatch(
      /^\[This file cannot be attached whole.*\]\n"a\.txt", pages 1-2 of 5\n/,
    );
    expect(first.content).toContain('line 0 of the text');
    expect(first.content).toContain('read on from page 3');
    expect(first.artifact).toBeUndefined();
    expect(last.content).toContain('line 899 of the text');
    expect(last.content).not.toContain('More follows');
  });

  it('stays within the pages the server allows', async () => {
    const config = { projects: { files: { read: { maxPages: 1 } } } };
    const { call } = await openTool({ files: [record('a', { text: lines })], config });

    expect((await call({ file: 'a.txt', count: 50 })).content).toContain('page 1 of 5');
  });

  it('hands a scanned page to the model as a picture, and to nobody else', async () => {
    const jpeg = await sharp({
      create: { width: 600, height: 800, channels: 3, background: '#fff' },
    })
      .jpeg()
      .toBuffer();
    const files = [record('scan', { filename: 'scan.pdf', type: 'application/pdf' })];
    const { call } = await openTool({
      files,
      bytes: createPdf([{ scan: { jpeg, width: 600, height: 800 } }]),
    });

    const { content, artifact } = await call({ file: 'scan.pdf' });

    expect(content).toContain('[Attached as a picture]');
    expect(artifact?.[MODEL_ONLY_ARTIFACT_KEY]).toBe(true);
    expect(artifact?.content).toHaveLength(1);
    expect(artifact?.content[0].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('says so when the model cannot see a picture', async () => {
    const files = [record('photo', { filename: 'photo.png', type: 'image/png' })];
    const { call } = await openTool({ files, vision: false });

    const { content, artifact } = await call({ file: 'photo.png' });

    expect(content).toContain('cannot see images');
    expect(artifact).toBeUndefined();
  });

  it('opens nothing but the files the project reads on demand', async () => {
    const files = [record('a', { text: 'open' }), record('b', { text: 'hidden' })];
    const context = contextOf(['a', 'b'], { read_file_ids: ['a'] });
    const { call, getProjectFiles } = await openTool({ files, context });

    const { content } = await call({ file: 'b.txt' });

    expect(content).toContain('no project file named "b.txt"');
    expect(content).toContain('Available: "a.txt"');
    expect(content).not.toContain('hidden');
    expect(getProjectFiles.mock.calls.flatMap(([{ files: refs }]) => refs)).toEqual([
      { file_id: 'a', user: user.id },
    ]);
  });

  it('keeps the reason of a storage failure from the model', async () => {
    const files = [record('a', { filename: 'a.pdf', type: 'application/pdf' })];
    const { call } = await openTool({ files, bytes: new Error('secret-bucket is down') });

    const { content } = await call({ file: 'a.pdf' });

    expect(content).toMatch(/could not be read/);
    expect(content).not.toContain('secret-bucket');
  });

  it('withholds pages the content policy refuses', async () => {
    const files = [record('a', { text: 'code TOPSECRET-42' })];
    const { call } = await openTool({ files, config: { filters } });

    const { content } = await call({ file: 'a.txt' });

    expect(content).toContain('content policy');
    expect(content).not.toContain('TOPSECRET');
  });
});

describe('read_project_file with an agent that takes attachments', () => {
  const pdf = () => record('plan', { filename: 'plan.pdf', type: 'application/pdf' });
  const share = (wholeShare: number) => ({ projects: { files: { read: { wholeShare } } } });

  it('attaches the original PDF, untouched and whole, even when a page is asked for', async () => {
    const bytes = createPdf([{ text: 'one' }, { text: 'two' }]);
    const { call } = await openTool({ files: [pdf()], bytes, agent: agentOf() });

    const { content, artifact } = await call({ file: 'plan.pdf', page: 2, images: true });

    expect(content).toContain('"plan.pdf" is attached whole');
    expect(getEnclosure(artifact)).toEqual([
      { type: 'text', text: '[Project file: "plan.pdf"]' },
      expect.objectContaining({
        type: 'document',
        source: {
          type: 'base64',
          media_type: 'application/pdf',
          data: bytes.toString('base64'),
        },
      }),
    ]);
  });

  it('attaches the image as it is stored', async () => {
    const files = [record('photo', { filename: 'photo.png', type: 'image/png' })];
    const { call, encodeImages } = await openTool({ files, agent: agentOf() });

    const enclosure = getEnclosure((await call({ file: 'photo.png' })).artifact);

    expect(encodeImages).toHaveBeenCalledTimes(1);
    expect(enclosure?.[1]).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,b3JpZ2luYWw=' },
    });
  });

  it('attaches the full text of a text file, also for a model without pictures', async () => {
    const text = 'a line of the text\n'.repeat(3_000);
    const { call } = await openTool({
      files: [record('a', { text })],
      agent: agentOf(),
      vision: false,
    });

    expect(getEnclosure((await call({ file: 'a.txt' })).artifact)).toEqual([
      { type: 'text', text: `[Project file: "a.txt"]\n${text}` },
    ]);
  });

  it('gives a PDF by page to a model without pictures', async () => {
    const bytes = createPdf([{ text: 'only page' }]);
    const { call } = await openTool({ files: [pdf()], bytes, agent: agentOf(), vision: false });

    const { content, artifact } = await call({ file: 'plan.pdf' });

    expect(content).toContain('only page');
    expect(artifact).toBeUndefined();
  });

  it('reads by page once the files of one reply would take too much of the context', async () => {
    const bytes = createPdf([{ text: 'one' }]);
    const files = [pdf(), record('next', { filename: 'next.pdf', type: 'application/pdf' })];
    const agent = agentOf({ maxContextTokens: 6_000 });
    const { call } = await openTool({ files, bytes, agent });

    const first = await call({ file: 'plan.pdf' });
    const second = await call({ file: 'next.pdf' });

    expect(getEnclosure(first.artifact)).toBeDefined();
    expect(getEnclosure(second.artifact)).toBeUndefined();
    expect(second.content).toMatch(/cannot be attached whole.*\n"next\.pdf", page 1 of 1/);
  });

  it('always reads by page when the share is 0', async () => {
    const bytes = createPdf([{ text: 'one' }]);
    const { call } = await openTool({ files: [pdf()], bytes, agent: agentOf(), config: share(0) });

    expect(getEnclosure((await call({ file: 'plan.pdf' })).artifact)).toBeUndefined();
  });

  it('uses a block that an agent of another provider in the conversation can read', async () => {
    const others = [
      agentOf({
        provider: 'openAI',
        model_parameters: { model: 'gpt-test' },
        deliveryRouting: { endpoint: 'openAI' } as WholeFileAgent['deliveryRouting'],
      }),
    ];
    const bytes = createPdf([{ text: 'one' }]);
    const { call } = await openTool({ files: [pdf()], bytes, agent: agentOf(), others });

    const enclosure = getEnclosure((await call({ file: 'plan.pdf' })).artifact);

    expect(enclosure?.[1]).toMatchObject({ type: 'file', mime_type: 'application/pdf' });
  });

  it('withholds a file the content policy refuses', async () => {
    const files = [record('a', { text: 'code TOPSECRET-42' })];
    const { call } = await openTool({ files, config: { filters }, agent: agentOf() });

    const { content, artifact } = await call({ file: 'a.txt' });

    expect(content).toContain('content policy');
    expect(getEnclosure(artifact)).toBeUndefined();
  });

  it('keeps the reason of a storage failure from the model', async () => {
    const { call } = await openTool({
      files: [pdf()],
      bytes: new Error('secret-bucket is down'),
      agent: agentOf(),
    });

    const { content } = await call({ file: 'plan.pdf' });

    expect(content).toMatch(/could not be read/);
    expect(content).not.toContain('secret-bucket');
  });
});
