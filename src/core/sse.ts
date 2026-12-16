import type { Response } from 'express';

/**
 * Turns a response into a server-sent event stream. The signal aborts when the client goes away,
 * so work done for it can stop; a comment line every 15s keeps proxies from timing out quiet streams.
 */
export const openStream = (res: Response) => {
  res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const write = (chunk: string) => {
    if (!res.writableEnded && !res.destroyed) res.write(chunk);
  };
  const stop = new AbortController();
  res.on('close', () => stop.abort());
  const heartbeat = setInterval(() => write(': ping\n\n'), 15_000);
  return {
    emit: (event: string, data: unknown) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    signal: stop.signal,
    close: () => {
      clearInterval(heartbeat);
      res.end();
    },
  };
};
