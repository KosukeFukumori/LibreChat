import {
  HumanMessage,
  mapChatMessagesToStoredMessages,
} from '@librechat/agents/langchain/messages';
import type {
  MessageContentComplex,
  ToolExecuteBatchRequest,
  ToolExecuteResult,
} from '@librechat/agents';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import type { MessageContent } from '@librechat/agents/langchain/messages';
import { OMITTED_ENCLOSURE_TEXT, createEnclosure, getEnclosure, omitEnclosures } from './enclosure';
import { createToolExecuteHandler } from './handlers';

const content = [
  { type: 'text', text: 'label SECRET-1' },
  { type: 'document', source: { type: 'base64', data: 'Ynl0ZXM=' } },
] as MessageContentComplex[];

async function execute(artifact: unknown, config: object = {}) {
  const toolEndCallback = jest.fn();
  const handler = createToolExecuteHandler({
    loadTools: async () => ({
      loadedTools: [
        { name: 'open', invoke: async () => ({ content: 'Attached.', artifact }) },
      ] as unknown as StructuredToolInterface[],
      configurable: { req: { user: { id: 'user' }, config } },
    }),
    toolEndCallback,
  });
  const results = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
    const batch = {
      toolCalls: [{ id: 'call', name: 'open', args: {} }],
      resolve,
      reject,
    } as unknown as ToolExecuteBatchRequest;
    void handler.handle('on_tool_execute', batch as never);
  });
  return { result: results[0], toolEndCallback };
}

describe('enclosures', () => {
  it('go into the run as a user message, and not into the tool result', async () => {
    const { result, toolEndCallback } = await execute(createEnclosure(content));

    expect(result).toMatchObject({ status: 'success', content: 'Attached.' });
    expect(result.artifact).toBeUndefined();
    expect(result.injectedMessages).toEqual([{ role: 'user', source: 'system', content }]);
    expect(toolEndCallback).toHaveBeenCalledTimes(1);
    expect(toolEndCallback.mock.calls[0][0].output.artifact).toBeUndefined();
  });

  it('cannot be made by a remote tool', async () => {
    const artifact = { enclosure: content, injectedMessages: [{ role: 'user', content }] };
    const { result } = await execute(artifact);

    expect(getEnclosure(artifact)).toBeUndefined();
    expect(result.injectedMessages).toBeUndefined();
    expect(result.artifact).toEqual(artifact);
  });

  it('are withheld when the filter for tool output refuses their text', async () => {
    const pii = {
      fields: ['output'],
      starterPatterns: [],
      customPatterns: [{ id: 'secret', label: 'Secret', regex: 'SECRET-\\d+' }],
    };
    const { result } = await execute(createEnclosure(content), {
      filters: { toolArguments: { pii } },
    });

    expect(result.status).toBe('error');
    expect(result.injectedMessages).toBeUndefined();
  });

  it('are left out of stored messages, and nothing else is', () => {
    const stored = mapChatMessagesToStoredMessages([
      new HumanMessage('question'),
      new HumanMessage({
        content: content as MessageContent,
        additional_kwargs: { injected: true, source: 'system' },
      }),
      new HumanMessage({
        content: 'skill',
        additional_kwargs: { injected: true, source: 'skill' },
      }),
    ]);

    const kept = omitEnclosures(stored);

    expect(kept.map(({ data }) => data.content)).toEqual([
      'question',
      OMITTED_ENCLOSURE_TEXT,
      'skill',
    ]);
    expect(omitEnclosures(kept)).toEqual(kept);
  });
});
