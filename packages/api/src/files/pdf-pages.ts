import type { PdfPageLine, PdfReaderLine, PdfReadRequest } from './pdf-reader.cts';
import { createConcurrencyLimiter } from '~/utils/promise';
import { runPdfProcess } from './pdf-process';

export type { PdfPageLine, PdfReadRequest } from './pdf-reader.cts';

export type PdfReadResult =
  | {
      ok: true;
      total: number;
      pages: PdfPageLine[];
      /** A time or memory limit ended the reading before the page after the last one here. */
      stopped: boolean;
    }
  | { ok: false; error: { code: 'password' | 'invalid' | 'range' | 'limit'; total?: number } };

/**
 * Rendering is slower and larger than counting pages, so it has slots of its own instead of the
 * encoding slots that every attachment of every chat shares.
 */
const limit = createConcurrencyLimiter(2);

/** Reads pages of a PDF in a process of its own. Throws only when `signal` is aborted. */
export function readPdfPages(
  input: Buffer,
  request: PdfReadRequest,
  limits: { timeoutMs: number; maxMemoryMiB: number; signal?: AbortSignal },
): Promise<PdfReadResult> {
  return limit(async () => {
    limits.signal?.throwIfAborted();
    const pages: PdfPageLine[] = [];
    let total: number | undefined;
    let code: 'password' | 'invalid' | 'range' | undefined;
    let rest = '';
    const maxOutput = request.maxImageChars * 2 + request.maxChars * 12 + 1_000_000;
    let received = 0;
    const { ended } = await runPdfProcess({
      script: 'pdf-reader',
      args: [JSON.stringify(request)],
      input,
      ...limits,
      onOutput: (chunk) => {
        received += chunk.length;
        const lines = (rest + chunk).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
          const parsed = JSON.parse(line) as PdfReaderLine;
          if ('error' in parsed) {
            code = parsed.error;
          } else if ('total' in parsed) {
            total = parsed.total;
          } else {
            pages.push(parsed);
          }
        }
        return received <= maxOutput;
      },
    });
    limits.signal?.throwIfAborted();
    if (code != null) {
      return { ok: false, error: { code, total } };
    }
    if (total == null) {
      return { ok: false, error: { code: ended ? 'invalid' : 'limit' } };
    }
    return { ok: true, total, pages, stopped: !ended };
  }, limits.signal);
}
