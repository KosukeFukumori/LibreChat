import { AIMessage, HumanMessage, SystemMessage } from '@librechat/agents/langchain/messages';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { ProjectContextMessage, ProjectContextPart } from './message';
import type { ResolvedChatProjectContext } from './context';
import type { ProjectFileRecord } from './resources';
import {
  PROJECT_CONTEXT_MESSAGE_ID,
  applyProjectContextMessage,
  buildProjectContextMessage,
} from './message';

const textOf = (message: BaseMessage): string =>
  (message.content as ProjectContextPart[])
    .filter((part) => part.type === 'text')
    .map((part) => part.text as string)
    .join('\n');

/** 1 文字 1 トークンとして数える。 */
const tokenCounter = (message: BaseMessage): number =>
  typeof message.content === 'string' ? message.content.length : textOf(message).length;

function record(overrides: Partial<ProjectFileRecord> & { file_id: string }): ProjectFileRecord {
  return {
    _id: `id-${overrides.file_id}`,
    filename: `${overrides.file_id}.txt`,
    filepath: `/uploads/${overrides.file_id}`,
    object: 'file',
    type: 'text/plain',
    bytes: 10,
    usage: 0,
    context: 'message_attachment',
    user: 'owner',
    ...overrides,
  };
}

function context(fileIds: string[], contextIds = fileIds): ResolvedChatProjectContext {
  return {
    projectId: 'p1',
    contextRevision: 1,
    instructions: '',
    file_ids: fileIds,
    context_file_ids: contextIds,
    resources: [],
  };
}

function contextMessage(tokenCount: number): ProjectContextMessage {
  return {
    message: new HumanMessage({ id: PROJECT_CONTEXT_MESSAGE_ID, content: 'files' }),
    tokenCount,
    fileIds: ['a'],
    skipped: [],
  };
}

describe('buildProjectContextMessage', () => {
  const encode = jest.fn(async (file: ProjectFileRecord): Promise<ProjectContextPart[]> => {
    if (file.file_id === 'broken') {
      throw new Error('storage miss');
    }
    return [{ type: 'image_url', image_url: { url: `data:${file.type};base64,AAAA` } }];
  });

  beforeEach(() => encode.mockClear());

  it('returns null without context files', async () => {
    const getProjectFiles = jest.fn();
    const result = await buildProjectContextMessage({
      context: context(['a'], []),
      userId: 'owner',
      getProjectFiles,
      encode,
      tokenCounter,
    });
    expect(result).toBeNull();
    expect(getProjectFiles).not.toHaveBeenCalled();
  });

  it('reads owner-scoped records, unindexed ones included, in the project order', async () => {
    const getProjectFiles = jest
      .fn()
      .mockResolvedValue([
        record({ file_id: 'b', text: 'second' }),
        record({ file_id: 'a', text: 'first' }),
        record({ file_id: 'img', type: 'image/png', filename: 'photo.png' }),
      ]);
    const result = await buildProjectContextMessage({
      context: context(['a', 'img', 'b']),
      userId: 'owner',
      tenantId: 'tenant-a',
      getProjectFiles,
      encode,
      tokenCounter,
    });

    expect(getProjectFiles).toHaveBeenCalledWith({
      fileIds: ['a', 'img', 'b'],
      userId: 'owner',
      tenantId: 'tenant-a',
      includeContent: true,
      includeUnindexed: true,
    });
    expect(result?.fileIds).toEqual(['a', 'img', 'b']);
    expect(result?.message.id).toBe(PROJECT_CONTEXT_MESSAGE_ID);
    const parts = result?.message.content as ProjectContextPart[];
    expect(parts.map((part) => part.type)).toEqual(['text', 'text', 'text', 'image_url', 'text']);
    expect(parts[1].text).toBe('[Project file 1: "a.txt"]\nfirst');
    /* 画像の前にはファイル名の文を置く。 */
    expect(parts[2].text).toBe('[Project file 2: "photo.png"]');
    expect(parts[4].text).toBe('[Project file 3: "b.txt"]\nsecond');
    expect(encode).toHaveBeenCalledWith(
      expect.objectContaining({
        file_id: 'img',
        llmDeliveryPath: 'provider',
        metadata: expect.objectContaining({ destinationChosen: true }),
      }),
    );
  });

  it('leaves broken and missing files out, naming them in the message', async () => {
    const getProjectFiles = jest
      .fn()
      .mockResolvedValue([
        record({ file_id: 'a', text: 'kept' }),
        record({ file_id: 'broken', type: 'application/pdf', filename: 'scan.pdf' }),
      ]);
    const result = await buildProjectContextMessage({
      context: context(['a', 'broken', 'gone']),
      userId: 'owner',
      getProjectFiles,
      encode,
      tokenCounter,
    });

    expect(result?.fileIds).toEqual(['a']);
    expect(result?.skipped).toEqual(['scan.pdf', 'gone']);
    const intro = (result?.message.content as ProjectContextPart[])[0].text as string;
    expect(intro).toContain('could not be read');
    expect(intro).toContain('"scan.pdf"');
  });

  it('falls back to extracted text when the provider takes no PDF', async () => {
    const getProjectFiles = jest
      .fn()
      .mockResolvedValue([record({ file_id: 'doc', type: 'application/pdf', text: 'pdf text' })]);
    const result = await buildProjectContextMessage({
      context: context(['doc']),
      userId: 'owner',
      getProjectFiles,
      encode: async () => [],
      tokenCounter,
    });
    expect(textOf(result!.message)).toContain('pdf text');
  });

  it('reads the original of a text file that has no extracted text', async () => {
    const read = jest.fn().mockResolvedValue(Buffer.from('from storage'));
    const getProjectFiles = jest.fn().mockResolvedValue([record({ file_id: 'notes' })]);
    const result = await buildProjectContextMessage({
      context: context(['notes']),
      userId: 'owner',
      getProjectFiles,
      encode,
      read,
      tokenCounter,
    });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ file_id: 'notes', llmDeliveryPath: 'text' }),
      expect.any(Number),
    );
    expect(textOf(result!.message)).toContain('from storage');
  });

  it('counts PDFs by the larger of the SDK count and the estimate', async () => {
    const getProjectFiles = jest
      .fn()
      .mockResolvedValue([record({ file_id: 'doc', type: 'application/pdf', bytes: 600_000 })]);
    const result = await buildProjectContextMessage({
      context: context(['doc']),
      userId: 'owner',
      getProjectFiles,
      encode,
      tokenCounter,
    });
    /* 600KB の PDF は base64 で 800,000 文字、11 ページ相当 × 1,500 トークン。 */
    expect(result!.tokenCount).toBeGreaterThanOrEqual(16_500);
  });
});

describe('applyProjectContextMessage', () => {
  const system = new SystemMessage('system');
  const first = new HumanMessage('first question');
  const answer = new AIMessage('answer');
  const latest = new HumanMessage('latest question');

  it('places the files right after the system prefix and shifts the token map', () => {
    const result = applyProjectContextMessage({
      context: contextMessage(100),
      messages: [system, first, answer, latest],
      indexTokenCountMap: { 0: 5, 1: 10, 2: 20, 3: 30 },
      maxContextTokens: 10_000,
    });
    expect(result.position).toBe('head');
    expect(result.messages.map((message) => message.id ?? message.content)).toEqual([
      'system',
      PROJECT_CONTEXT_MESSAGE_ID,
      'first question',
      'answer',
      'latest question',
    ]);
    expect(result.indexTokenCountMap).toEqual({ 0: 5, 1: 100, 2: 10, 3: 20, 4: 30 });
  });

  it('moves the files before the latest user message when the window is tight', () => {
    const result = applyProjectContextMessage({
      context: contextMessage(600),
      messages: [first, answer, latest],
      indexTokenCountMap: { 0: 100, 1: 100, 2: 100 },
      maxContextTokens: 1_000,
    });
    expect(result.position).toBe('latest');
    expect(result.messages[2].id).toBe(PROJECT_CONTEXT_MESSAGE_ID);
    expect(result.messages[3]).toBe(latest);
    expect(result.indexTokenCountMap).toEqual({ 0: 100, 1: 100, 2: 600, 3: 100 });
  });

  it('never inserts the same files twice', () => {
    const once = applyProjectContextMessage({
      context: contextMessage(10),
      messages: [first, latest],
      indexTokenCountMap: { 0: 1, 1: 1 },
      maxContextTokens: 1_000,
    });
    const twice = applyProjectContextMessage({
      context: contextMessage(10),
      messages: once.messages,
      indexTokenCountMap: once.indexTokenCountMap,
      maxContextTokens: 1_000,
    });
    expect(
      twice.messages.filter((message) => message.id === PROJECT_CONTEXT_MESSAGE_ID),
    ).toHaveLength(1);
    expect(twice.indexTokenCountMap).toEqual({ 0: 10, 1: 1, 2: 1 });
  });

  it('refuses files that alone exceed the window with an input-length error', () => {
    expect(() =>
      applyProjectContextMessage({
        context: contextMessage(950),
        messages: [latest],
        indexTokenCountMap: { 0: 1 },
        maxContextTokens: 1_000,
      }),
    ).toThrow(/"type":"INPUT_LENGTH","info":"950 \/ 900"/);
  });

  it('leaves the conversation unchanged without project files', () => {
    const messages = [first];
    const result = applyProjectContextMessage({
      context: null,
      messages,
      indexTokenCountMap: { 0: 1 },
    });
    expect(result.messages).toBe(messages);
    expect(result.position).toBe('none');
  });
});
