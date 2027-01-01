import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import type { PdfPageCountLimits } from 'librechat-data-provider';
import { createConcurrencyLimiter } from '~/utils/promise';
import { runGuardedEncode } from './encode/memoryGuard';
import { DocumentServiceError } from './upload/errors';
import { childEnv } from '~/utils/childEnv';

// Page counting is validation only. Keep its CPU and V8 heap off the request
// process. A single parser slot is a process-wide invariant so user PDFs cannot
// occupy multiple shared encoding slots or run multiple parser heaps at once.
const limit = createConcurrencyLimiter(1);
const MAX_OUTPUT_BYTES = 16;
const MEMORY_CHECK_MS = 25;

/**
 * Runs one of the standalone PDF scripts on a document, within a time and a memory limit.
 * `onOutput` gets the output as it arrives and answers `false` to stop the process.
 * @returns Whether the process ended by itself and without an error, and in `failure` the time limit
 * or failed start that ended it, neither of which says anything about the PDF.
 */
export function runPdfProcess({
  script,
  args = [],
  input,
  timeoutMs,
  maxMemoryMiB,
  signal,
  onOutput,
}: {
  script: 'pdf-parser' | 'pdf-reader';
  args?: string[];
  input: Buffer;
  timeoutMs: number;
  maxMemoryMiB: number;
  signal?: AbortSignal;
  onOutput: (chunk: string) => boolean;
}): Promise<{ ended: boolean; failure?: DocumentServiceError }> {
  return new Promise((resolve) => {
    const path = join(
      __dirname,
      __filename.endsWith('.ts') ? `${script}.cts` : `files/${script}.cjs`,
    );
    const child = spawn(
      process.execPath,
      [`--max-old-space-size=${Math.floor(maxMemoryMiB / 2)}`, path, ...args],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: childEnv('worker'),
        windowsHide: true,
      },
    );
    let stopped = false;
    let closed = false;
    let failure: DocumentServiceError | undefined;
    let monitor: ReturnType<typeof setTimeout> | undefined;
    const stop = (reason?: DocumentServiceError) => {
      if (stopped || closed) return;
      stopped = true;
      failure = reason;
      if (child.pid != null) child.kill('SIGKILL');
    };
    const abort = () => stop();
    const timer = setTimeout(() => stop(new DocumentServiceError('BUSY')), timeoutMs);
    const checkMemory = async () => {
      if (stopped || closed) return;
      // On Linux, also check RSS so decoded streams and native allocations
      // outside the V8 heap count against the parser's memory budget.
      const status = await readFile(`/proc/${child.pid}/status`, 'utf8').catch(() => null);
      if (stopped || closed || status === null) return;
      const rss = Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]);
      if (rss > maxMemoryMiB * 1024) {
        stop();
        return;
      }
      monitor = setTimeout(() => void checkMemory(), MEMORY_CHECK_MS);
    };
    if (process.platform === 'linux' && child.pid != null) {
      monitor = setTimeout(() => void checkMemory(), MEMORY_CHECK_MS);
    }
    child.stdin.on('error', () => stop());
    child.stdout.on('error', () => stop());
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stopped) return;
      if (!onOutput(chunk)) {
        stop();
      }
    });
    child.once('error', () => stop(new DocumentServiceError('UNAVAILABLE')));
    child.once('close', (code) => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(monitor);
      signal?.removeEventListener('abort', abort);
      resolve({ ended: !stopped && code === 0, failure });
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      stop();
    }
    child.stdin.end(input);
  });
}

/**
 * @returns The page count, or `null` when the PDF cannot be read within its memory.
 * @throws {DocumentServiceError} when the time ran out or the process did not start, neither of which
 * says anything about the PDF.
 */
export function parsePdfInProcess(
  input: Buffer,
  { timeoutMs, maxMemoryMiB }: PdfPageCountLimits,
): Promise<number | null> {
  return limit(() =>
    runGuardedEncode(input.length, async () => {
      let output = '';
      const { ended, failure } = await runPdfProcess({
        script: 'pdf-parser',
        input,
        timeoutMs,
        maxMemoryMiB,
        onOutput: (chunk) => {
          output += chunk;
          return output.length <= MAX_OUTPUT_BYTES;
        },
      });
      if (failure) {
        throw failure;
      }
      const pages = Number(output);
      return ended && /^\d+$/.test(output) && Number.isSafeInteger(pages) ? pages : null;
    }),
  );
}
