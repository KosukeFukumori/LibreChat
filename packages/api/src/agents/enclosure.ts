import type { InjectedMessage, MessageContentComplex } from '@librechat/agents';
import type { StoredMessage } from '@librechat/agents/langchain/messages';

/**
 * Files a tool hands to the model as a user message after its result, in the shape of attachments.
 *
 * The agents SDK turns a document inside a tool's `artifact.content` into text and cuts it, so a
 * file that must arrive whole cannot travel there. The key is a symbol so that nothing a remote
 * tool returns can add messages to the run.
 */
const enclosureKey: unique symbol = Symbol('enclosure');

/** Tells these messages from the others that are added to a run: skills, hooks and steers. */
const SOURCE = 'system';

export const OMITTED_ENCLOSURE_TEXT =
  '[The file attached here is no longer in this conversation. Open it again to see it.]';

export const createEnclosure = (content: MessageContentComplex[]): Record<string, unknown> => ({
  [enclosureKey]: content,
});

/** The content to add to the run, when `artifact` is an enclosure. */
export function getEnclosure(artifact: unknown): MessageContentComplex[] | undefined {
  return artifact != null && typeof artifact === 'object' && enclosureKey in artifact
    ? (artifact[enclosureKey] as MessageContentComplex[])
    : undefined;
}

/** Not marked `isMeta`, because the SDK keeps such messages out of the prompt cache. */
export const toEnclosureMessage = (content: MessageContentComplex[]): InjectedMessage => ({
  role: 'user',
  source: SOURCE,
  content,
});

/** The parts a text filter can read. The bytes of a file are not text. */
export const getEnclosureText = (content: MessageContentComplex[]): string[] =>
  content.flatMap((part) => ('text' in part && typeof part.text === 'string' ? [part.text] : []));

/** Leaves the files out of messages that are about to be stored. */
export function omitEnclosures(messages: StoredMessage[]): StoredMessage[] {
  return messages.map((message) => {
    const metadata = message.data.additional_kwargs;
    return metadata?.injected === true && metadata.source === SOURCE
      ? { ...message, data: { ...message.data, content: OMITTED_ENCLOSURE_TEXT } }
      : message;
  });
}
