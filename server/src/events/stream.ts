import type { Subscriber } from "./bus.ts";

/** An NDJSON response body for a subscriber: it ends when the stream is over, and the subscriber is released when the client goes away. */
export function subscriberBody(sub: Subscriber, signal?: AbortSignal): ReadableStream<Uint8Array> {
  const done = () => sub.close();
  signal?.addEventListener("abort", done, { once: true });
  return new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        const chunk = typeof sub.nextChunk === "function"
          ? await sub.nextChunk()
          : await sub.next().then((b) => (b ? (b.length === 1 ? b[0] : Buffer.concat(b)) : null));
        if (!chunk) {
          signal?.removeEventListener("abort", done);
          sub.close();
          ctl.close();
          return;
        }
        // one chunk per batch: the lines were encoded once for everybody
        ctl.enqueue(chunk);
      },
      cancel() {
        done();
      },
    },
    { highWaterMark: 0 },
  );
}

