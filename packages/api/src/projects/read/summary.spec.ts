import sharp from 'sharp';
import mongoose from 'mongoose';
import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { FileContext, FileSources } from 'librechat-data-provider';
import { createModels, createMethods } from '@librechat/data-schemas';
import type { AllMethods, IChatProject, IMongoFile } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { ProjectSummaryDeps } from './summary';
import type { StrategyFunctions } from '~/types';
import { cleanSummary, createProjectSummarizer, getSummaryConfig } from './summary';
import { createPdf } from '~/files/encode/pdf.fixture';

jest.setTimeout(60_000);

const user = new mongoose.Types.ObjectId().toString();

interface ModelRequest {
  model: string;
  messages: Array<{
    content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
  }>;
}

let mongo: MongoMemoryServer;
let db: AllMethods;
let File: mongoose.Model<IMongoFile>;
let ChatProject: mongoose.Model<IChatProject>;
const originals = new Map<string, Buffer>();

/** An OpenAI-compatible server. Each answer can wait for the test. */
const model = {
  requests: [] as ModelRequest[],
  status: 200,
  answer: 'A plan.',
  hold: Promise.resolve() as Promise<unknown>,
};
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', async () => {
    model.requests.push(JSON.parse(body));
    await model.hold;
    res.writeHead(model.status, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        created: 0,
        model: 'small',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: model.answer },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 },
      }),
    );
  });
});

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  Object.assign(mongoose.models, createModels(mongoose));
  File = mongoose.models.File;
  ChatProject = mongoose.models.ChatProject;
  db = createMethods(mongoose);
  await mongoose.connect(mongo.getUri());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  Object.assign(model, { requests: [], status: 200, answer: 'A plan.', hold: Promise.resolve() });
  originals.clear();
  await Promise.all([
    File.deleteMany({}),
    ChatProject.deleteMany({}),
    mongoose.models.Transaction.deleteMany({}),
    mongoose.models.Balance.deleteMany({}),
  ]);
});

const request = (
  summary: Record<string, unknown> | undefined = {},
  config: Record<string, unknown> = {},
) =>
  ({
    user: { id: user },
    body: {},
    config: {
      endpoints: {
        allowedAddresses: [`127.0.0.1:${(server.address() as AddressInfo).port}`],
        custom: [
          {
            name: 'Small',
            apiKey: 'key',
            baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
            models: { default: ['small', { name: 'blind', vision: false }] },
          },
        ],
      },
      projects: { files: { summary: { provider: 'Small', model: 'small', ...summary } } },
      ...config,
    },
  }) as never;

const summarizer = (overrides: Partial<ProjectSummaryDeps> = {}) =>
  createProjectSummarizer({
    ...db,
    getStrategyFunctions: () =>
      ({
        getDownloadStream: async (_req: unknown, path: string) =>
          Readable.from([originals.get(path) ?? Buffer.from('')]),
      }) as unknown as StrategyFunctions,
    ...overrides,
  });

async function projectWith(
  files: Array<Partial<IMongoFile> & { file_id: string }>,
  fields: Partial<IChatProject> = {},
) {
  await File.create(
    files.map((file) => ({
      user,
      filename: `${file.file_id}.txt`,
      filepath: `/${file.file_id}`,
      type: 'text/plain',
      bytes: 12,
      source: FileSources.local,
      context: FileContext.message_attachment,
      ...file,
    })),
  );
  const ids = files.map(({ file_id }) => file_id);
  const project = await ChatProject.create({
    name: 'P',
    user,
    nextConversationExpiryAt: null,
    file_ids: ids,
    read_file_ids: ids,
    ...fields,
  });
  return {
    project: project.toObject() as IChatProject,
    files: ids.map((file_id) => ({ file_id, user })),
  };
}

const summariesOf = async (project: IChatProject) =>
  (await ChatProject.findById(project._id).lean<IChatProject>())?.file_summaries ?? [];

/** Waits for the background work, which nothing else reports. */
async function until<T>(check: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await check();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('The background work was not finished');
}

const settled = (project: IChatProject) =>
  until(async () => {
    const summaries = await summariesOf(project);
    const done = summaries.length > 0 && summaries.every(({ status }) => status !== 'pending');
    return done ? summaries : null;
  });

const textOf = ({ messages }: ModelRequest): string => {
  const { content } = messages[messages.length - 1];
  return typeof content === 'string' ? content : content.map(({ text }) => text ?? '').join('');
};
const picturesOf = ({ messages }: ModelRequest) => {
  const { content } = messages[messages.length - 1];
  return typeof content === 'string' ? [] : content.filter(({ type }) => type === 'image_url');
};

describe('getSummaryConfig', () => {
  const files = { summary: { provider: 'Small', model: 'small' } };

  it('fills in the limits', () => {
    expect(getSummaryConfig({ projects: { files } } as never)).toMatchObject({
      model: 'small',
      maxPages: 10,
      maxLength: 300,
    });
  });

  it.each([
    ['no model is defined', { files: {} }],
    ['it is switched off', { files: { summary: { ...files.summary, enabled: false } } }],
    ['projects take no files', { files: { ...files, enabled: false } }],
  ])('is null when %s', (_label, projects) => {
    expect(getSummaryConfig({ projects } as never)).toBeNull();
  });
});

describe('cleanSummary', () => {
  it('makes one line of at most the given length and drops visible reasoning', () => {
    expect(cleanSummary('<think>hm\n</think>\n A\n  plan. ', 50)).toBe('A plan.');
    expect(cleanSummary('あいうえお', 4)).toBe('あいう…');
  });
});

describe('createProjectSummarizer', () => {
  it('stores a summary made by the configured model and charges for it', async () => {
    const { project, files } = await projectWith([{ file_id: 'plan', text: 'The plan for 2026' }]);

    const started = await summarizer().start(request(), { project, files });

    expect(started).toEqual(['plan']);
    expect(await settled(project)).toMatchObject([
      { file_id: 'plan', status: 'ready', text: 'A plan.' },
    ]);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0].model).toBe('small');
    expect(textOf(model.requests[0])).toContain('The plan for 2026');
    expect(textOf(model.requests[0])).toContain('"plan.txt"');
    const charges = await mongoose.models.Transaction.find({ user }).lean<
      Array<{ context: string; rawAmount: number; model: string }>
    >();
    expect(charges.map(({ context, rawAmount }) => [context, rawAmount]).sort()).toEqual([
      ['project_file_summary', -100],
      ['project_file_summary', -7],
    ]);
  });

  it('shows the state while the model works', async () => {
    let release = () => {};
    model.hold = new Promise<void>((resolve) => (release = resolve));
    const { project, files } = await projectWith([{ file_id: 'plan', text: 'The plan' }]);

    await summarizer().start(request(), { project, files });

    expect(await summariesOf(project)).toMatchObject([{ status: 'pending', text: '' }]);
    release();
    await settled(project);
  });

  it('shows scanned pages to the model, and only text to a model that cannot see', async () => {
    const jpeg = await sharp({
      create: { width: 600, height: 800, channels: 3, background: '#fff' },
    })
      .jpeg()
      .toBuffer();
    originals.set('/scan', createPdf([{ scan: { jpeg, width: 600, height: 800 } }]));
    const scan = { file_id: 'scan', filename: 'scan.pdf', type: 'application/pdf' };

    const seen = await projectWith([scan]);
    await summarizer().start(request(), seen);
    expect(await settled(seen.project)).toMatchObject([{ status: 'ready' }]);
    expect(picturesOf(model.requests[0])).toHaveLength(1);

    await File.deleteMany({});
    const unseen = await projectWith([scan]);
    await summarizer().start(request({ model: 'blind' }), unseen);
    expect(await settled(unseen.project)).toMatchObject([{ status: 'failed' }]);
    expect(model.requests).toHaveLength(1);
  });

  it('leaves a finished summary alone until it is asked to redo it', async () => {
    const done = { file_id: 'plan', text: 'By hand', status: 'ready' as const, at: new Date() };
    const { project, files } = await projectWith([{ file_id: 'plan', text: 'The plan' }], {
      file_summaries: [done],
    });

    expect(await summarizer().start(request(), { project, files })).toEqual([]);
    expect(model.requests).toHaveLength(0);

    await summarizer().start(request(), { project, files, redo: true });
    expect(await settled(project)).toMatchObject([{ status: 'ready', text: 'A plan.' }]);
  });

  it('does not start twice while one is being made, but does after it was cut off', async () => {
    const pending = (at: Date) => ({
      file_summaries: [{ file_id: 'plan', text: '', status: 'pending' as const, at }],
    });
    const running = await projectWith([{ file_id: 'plan', text: 'x' }], pending(new Date()));
    expect(await summarizer().start(request(), { ...running, redo: true })).toEqual([]);

    await File.deleteMany({});
    const cut = await projectWith([{ file_id: 'plan', text: 'x' }], pending(new Date(0)));
    expect(await summarizer().start(request(), cut)).toEqual(['plan']);
    await settled(cut.project);
  });

  it('does not overwrite what somebody wrote in the meantime', async () => {
    let release = () => {};
    model.hold = new Promise<void>((resolve) => (release = resolve));
    const { project, files } = await projectWith([{ file_id: 'plan', text: 'The plan' }]);
    const saved = jest.fn(db.setChatProjectFileSummary);
    await summarizer({ setChatProjectFileSummary: saved }).start(request(), { project, files });
    await until(() => model.requests.length > 0);
    await db.setChatProjectFileSummary(user, String(project._id), {
      file_id: 'plan',
      text: 'By hand',
      status: 'ready',
      at: new Date(Date.now() + 1),
    });
    release();
    await until(() => saved.mock.calls.length === 3);

    expect(await saved.mock.results[2].value).toBe(false);
    expect(await summariesOf(project)).toMatchObject([{ status: 'ready', text: 'By hand' }]);
  });

  it('marks a failure of the model and keeps the earlier text', async () => {
    model.status = 400;
    const old = { file_id: 'plan', text: 'Old', status: 'ready' as const, at: new Date() };
    const { project, files } = await projectWith([{ file_id: 'plan', text: 'The plan' }], {
      file_summaries: [old],
    });

    await summarizer().start(request(), { project, files, redo: true });

    expect(await settled(project)).toMatchObject([{ status: 'failed', text: 'Old' }]);
  });

  it('sends nothing the content policy refuses', async () => {
    const customPatterns = [{ id: 'word', label: 'Word', regex: 'tangerine' }];
    const filters = { files: { pii: { starterPatterns: [], customPatterns } } };
    const { project, files } = await projectWith([
      { file_id: 'plan', text: 'the code word is tangerine' },
    ]);

    await summarizer().start(request({}, { filters }), { project, files });

    expect(await settled(project)).toMatchObject([{ status: 'failed' }]);
    expect(model.requests).toHaveLength(0);
  });

  it('spends nothing for a user whose balance is used up', async () => {
    await mongoose.models.Balance.create({ user, tokenCredits: 0 });
    const { project, files } = await projectWith([{ file_id: 'plan', text: 'The plan' }]);

    await summarizer().start(request({}, { balance: { enabled: true } }), { project, files });

    expect(await settled(project)).toMatchObject([{ status: 'failed' }]);
    expect(model.requests).toHaveLength(0);
  });

  it('starts nothing without a model', async () => {
    const { project, files } = await projectWith([{ file_id: 'plan', text: 'The plan' }]);

    const started = await summarizer().start(request({}, { projects: { files: {} } }), {
      project,
      files,
    });

    expect(started).toEqual([]);
    expect(await summariesOf(project)).toEqual([]);
  });
});
