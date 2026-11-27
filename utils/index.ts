import { IncomingMessage, request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { Readable } from 'stream';

export function toReadableStream(fetchReadable: any): NodeJS.ReadableStream {
  if (!fetchReadable) return;
  return new Readable({
    async read() {
      if (!fetchReadable?.read) {
        this.emit('done');
        return;
      }

      const { value, done } = await fetchReadable.read();
      if (done) {
        this.emit('end');
        return;
      }

      this.push(value);
    },
  });
}

// Not fetch: undici gives up after 300 s of waiting for response headers.
export function postJson(url: string, body: unknown, timeoutMs: number): Promise<IncomingMessage> {
  const payload = Buffer.from(JSON.stringify(body));
  const send = url.startsWith('https:') ? httpsRequest : httpRequest;

  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = send(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
      },
      resolve,
    );

    request.setTimeout(timeoutMs, () => request.destroy(new Error(`${url} timed out`)));
    request.on('error', reject);
    request.end(payload);
  });
}

export async function readText(stream: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of stream) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) {
      stream.destroy();
      throw new Error(`Response is larger than ${maxBytes} bytes`);
    }
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks).toString('utf8');
}
