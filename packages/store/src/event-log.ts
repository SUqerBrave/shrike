import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export interface ReplayOptions {
  afterSeq?: number;
  onInvalid?: (line: number) => void;
}

// Keep only the current line and read buffer. A crash can leave an incomplete last line.
export function* replayEvents(runDir: string, options: ReplayOptions = {}): Generator<Record<string, unknown>> {
  const path = join(runDir, 'state', 'events.jsonl');
  if (!existsSync(path)) return;
  const fd = openSync(path, 'r');
  try {
    const decoder = new StringDecoder('utf8');
    const chunk = Buffer.alloc(64 * 1024);
    let tail = '';
    let line = 0;
    for (;;) {
      const size = readSync(fd, chunk, 0, chunk.length, null);
      const lines = (tail + (size ? decoder.write(chunk.subarray(0, size)) : decoder.end())).split('\n');
      if (size) tail = lines.pop()!;
      for (const raw of lines) {
        line++;
        if (!raw.trim()) continue;
        let event;
        try {
          event = JSON.parse(raw);
        } catch {
          options.onInvalid?.(line);
          continue;
        }
        if (!event || typeof event !== 'object' || Array.isArray(event)) {
          options.onInvalid?.(line);
          continue;
        }
        if (options.afterSeq !== undefined && !(event.seq > options.afterSeq)) continue;
        yield event;
      }
      if (!size) break;
    }
  } finally {
    closeSync(fd);
  }
}
