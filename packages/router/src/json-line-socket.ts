import type { Socket } from 'node:net';

/** LF-delimited JSON framing over one net.Socket, shared by daemon control and tunnel connections. */
export class JsonLineSocket {
  private readonly socket: Socket;
  private buffer = '';
  private readonly bufferedLines: string[] = [];
  private lineHandler?: (line: string) => void;
  private closeHandler?: () => void;
  private readonly lineWaiters: Array<{
    resolve: (line: string) => void;
    reject: (error: Error) => void;
  }> = [];
  private closed = false;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.onData(chunk));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.finishClose());
  }

  get isClosed(): boolean {
    return this.closed || this.socket.destroyed;
  }

  get socketRef(): Socket {
    return this.socket;
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
    const pending = this.bufferedLines.splice(0);
    for (const line of pending) handler(line);
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler;
    if (this.closed) queueMicrotask(handler);
  }

  nextLine(): Promise<string> {
    const buffered = this.bufferedLines.shift();
    if (buffered !== undefined) return Promise.resolve(buffered);
    if (this.closed) return Promise.reject(new Error('Daemon connection closed'));
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    this.lineWaiters.push({ resolve, reject });
    return promise;
  }

  send(message: unknown): boolean {
    if (this.closed || this.socket.destroyed) return false;
    this.socket.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  end(): void {
    if (!this.closed) this.socket.end();
  }

  destroy(): void {
    if (!this.closed) this.socket.destroy();
  }

  ref(): void {
    this.socket.ref();
  }

  unref(): void {
    this.socket.unref();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) continue;
      if (this.lineHandler) {
        this.lineHandler(line);
      } else {
        const waiter = this.lineWaiters.shift();
        if (waiter) waiter.resolve(line);
        else this.bufferedLines.push(line);
      }
    }
  }

  private finishClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.lineWaiters.splice(0)) {
      waiter.reject(new Error('Daemon connection closed'));
    }
    this.closeHandler?.();
  }
}

/** Read one JSON object from a socket line. */
export function parseJsonRecord(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
