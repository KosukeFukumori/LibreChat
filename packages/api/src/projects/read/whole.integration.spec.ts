import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { FileContext, FileSources } from 'librechat-data-provider';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import { GraphEvents, Providers, Run, createTokenCounter } from '@librechat/agents';
import type { ClientOptions } from '@librechat/agents';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { WholeFileAgent, WholeFileDeps } from './whole';
import type { StrategyFunctions } from '~/types';
import { createProjectFileToolResolver, registerProjectFileTool } from './tool';
import { createToolExecuteHandler } from '~/agents/handlers';
import { createPdf } from '~/files/encode/pdf.fixture';
import { READ_PROJECT_FILE } from './name';

jest.setTimeout(60_000);

/** Runs the real agents SDK against a local server, to see what a provider is sent. */

const user = { id: 'owner' };
const pdf = createPdf([{ text: 'one' }, { text: 'two' }]);
const base64 = pdf.toString('base64');
/** What the model asks for in its first two answers. The third one ends the run. */
const opened = ['plan.pdf', 'notes.txt'];

const event = (data: object, name?: string) =>
  `${name ? `event: ${name}\n` : ''}data: ${JSON.stringify(data)}\n\n`;

const completions = (turn: number): string => {
  const file = opened[turn];
  const delta = file
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_${turn}`,
            type: 'function',
            function: { name: READ_PROJECT_FILE, arguments: JSON.stringify({ file }) },
          },
        ],
      }
    : { role: 'assistant', content: 'Done.' };
  const chunk = (choice: object) =>
    event({
      id: `chat_${turn}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-test',
      choices: [{ index: 0, ...choice }],
    });
  return `${chunk({ delta, finish_reason: null })}${chunk({
    delta: {},
    finish_reason: file ? 'tool_calls' : 'stop',
  })}data: [DONE]\n\n`;
};

const anthropic = (turn: number): string => {
  const file = opened[turn];
  const block = file
    ? { type: 'tool_use', id: `toolu_${turn}`, name: READ_PROJECT_FILE, input: {} }
    : { type: 'text', text: '' };
  const delta = file
    ? { type: 'input_json_delta', partial_json: JSON.stringify({ file }) }
    : { type: 'text_delta', text: 'Done.' };
  const events: Array<{ type: string; [key: string]: unknown }> = [
    {
      type: 'message_start',
      message: {
        id: `msg_${turn}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: file ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ];
  return events.map((data) => event(data, data.type)).join('');
};

const google = (turn: number): string => {
  const file = opened[turn];
  const part = file
    ? { functionCall: { name: READ_PROJECT_FILE, args: { file } } }
    : { text: 'Done.' };
  return event({
    candidates: [{ index: 0, content: { role: 'model', parts: [part] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  });
};

interface Case {
  provider: Providers;
  model: string;
  answer: (turn: number) => string;
  options: (url: string) => object;
  /** The part that carries the original PDF in this provider's own request. */
  part: object;
}

const cases: Case[] = [
  {
    provider: Providers.OPENAI,
    model: 'gpt-test',
    answer: completions,
    options: (url) => ({ apiKey: 'test-placeholder', configuration: { baseURL: `${url}/v1` } }),
    part: {
      type: 'file',
      file: { filename: 'plan.pdf', file_data: `data:application/pdf;base64,${base64}` },
    },
  },
  {
    provider: Providers.ANTHROPIC,
    model: 'claude-test',
    answer: anthropic,
    options: (url) => ({ apiKey: 'test-placeholder', anthropicApiUrl: url, maxTokens: 100 }),
    part: {
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: base64 },
    },
  },
  {
    provider: Providers.GOOGLE,
    model: 'gemini-test',
    answer: google,
    options: (url) => ({ apiKey: 'test-placeholder', baseUrl: url }),
    part: { inlineData: { mimeType: 'application/pdf', data: base64 } },
  },
];

/** Every object inside `value`, however deep the provider nests its parts. */
function objectsOf(value: unknown): object[] {
  if (value == null || typeof value !== 'object') {
    return [];
  }
  return [value, ...Object.values(value).flatMap(objectsOf)];
}

describe('a project file the model opens', () => {
  let server: Server;
  let url: string;
  let answer: Case['answer'];
  let requests: unknown[];

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(answer(requests.length - 1));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it.each(cases)('reaches $provider untouched, and stays for the reply', async (current) => {
    const { provider, model, options, part } = current;
    requests = [];
    answer = current.answer;
    const files = [
      { file_id: 'a', filename: 'plan.pdf', type: 'application/pdf', bytes: pdf.length },
      { file_id: 'b', filename: 'notes.txt', type: 'text/plain', text: 'all of the notes' },
    ].map((file) => ({
      ...file,
      user: user.id,
      filepath: `/uploads/${file.file_id}`,
      source: FileSources.local,
      context: FileContext.message_attachment,
    }));
    const agent: WholeFileAgent = {
      provider,
      model_parameters: { model },
      deliveryRouting: { endpoint: provider } as WholeFileAgent['deliveryRouting'],
      maxContextTokens: 100_000,
    };
    const { toolRegistry, toolDefinitions } = registerProjectFileTool({});
    const load = createProjectFileToolResolver({
      encodeImages: jest.fn() as unknown as WholeFileDeps['encodeImages'],
      getProjectFiles: async ({ files: refs }) =>
        files.filter(({ file_id }) => refs.some((ref) => ref.file_id === file_id)) as never,
      getStrategyFunctions: () =>
        ({
          getDownloadStream: async () => Readable.from([pdf]),
        }) as unknown as StrategyFunctions,
    })({
      tool: READ_PROJECT_FILE,
      toolRegistry,
      context: { fileEncodingAgent: agent },
      req: {
        user,
        config: {},
        body: {},
        chatProjectContext: {
          files: files.map(({ file_id }) => ({ file_id, user: user.id })),
          read_file_ids: ['a', 'b'],
        },
      } as never,
    });
    const loaded = await load?.();
    const ended = jest.fn();
    const llmConfig = { provider, model, streaming: true, ...options(url) };
    const run = await Run.create({
      runId: `run-${provider}`,
      graphConfig: {
        type: 'standard',
        agents: [
          {
            agentId: 'agent',
            provider,
            clientOptions: llmConfig as unknown as ClientOptions,
            toolDefinitions,
            toolRegistry,
            maxContextTokens: 100_000,
          },
        ],
      },
      customHandlers: {
        [GraphEvents.ON_TOOL_EXECUTE]: createToolExecuteHandler({
          loadTools: async () => ({ loadedTools: loaded ? [loaded] : [] }),
          toolEndCallback: ended,
        }),
      },
      tokenCounter: await createTokenCounter(),
      indexTokenCountMap: {},
      returnContent: true,
    });

    await run.processStream(
      { messages: [new HumanMessage('What does the plan say?')] },
      { configurable: { thread_id: 'thread' }, version: 'v2' },
    );

    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[0])).not.toContain(base64);
    for (const request of requests.slice(1)) {
      expect(objectsOf(request)).toContainEqual(expect.objectContaining(part));
    }
    expect(JSON.stringify(requests[2])).toContain('all of the notes');
    /** What the chat shows and stores of the call holds none of the file. */
    expect(JSON.stringify(ended.mock.calls)).not.toContain(base64);
    expect(ended).toHaveBeenCalledTimes(2);
  });
});
