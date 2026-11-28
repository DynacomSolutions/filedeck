// A reader for NDJSON streams of the hub (disk pressure). One JSON value for each line. A bad line ends the read with an error.

const MAX_LINE = 4 * 1024 * 1024;

export async function readNdjson<T>(body: ReadableStream<Uint8Array>, onLine: (value: T) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      if (pending.length > MAX_LINE) throw new Error("The stream sent an oversized line.");
      for (const line of lines) if (line) onLine(JSON.parse(line) as T);
    }
  } finally {
    reader.releaseLock();
  }
}
