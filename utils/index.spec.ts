import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { postJson, readText } from './index';

describe('postJson', () => {
  let server: Server;
  let endpoint: string;
  let handler: (res: import('http').ServerResponse) => void;

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => handler(res));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it('gives up on an answer that never comes', async () => {
    handler = () => undefined;

    await expect(postJson(endpoint, {}, 200)).rejects.toThrow('timed out');
  });

  it('refuses an answer larger than the limit', async () => {
    handler = (res) => res.end('x'.repeat(2048));

    await expect(readText(await postJson(endpoint, {}, 5000), 1024)).rejects.toThrow('larger than');
  });
});
