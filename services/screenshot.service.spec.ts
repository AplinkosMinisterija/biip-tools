import { createServer, Server, ServerResponse } from 'http';
import { Errors, ServiceBroker } from 'moleculer';
import { AddressInfo } from 'net';
import ScreenshotService from './screenshot.service';
import { postJson } from '../utils';

describe('screenshot.batch', () => {
  const broker = new ServiceBroker({ logger: false });
  broker.createService(ScreenshotService);
  const originalEndpoint = process.env.CHROME_API_ENDPOINT;
  const originalFetch = global.fetch;
  const url = 'https://maps.example.test/rusys?screenshot=1&batch=1&place=1';
  const items = [{ place: 1 }, { place: 2 }];

  let server: Server;
  let received: { path?: string; body: string };
  let respond: (res: ServerResponse) => void;

  beforeAll(async () => {
    server = createServer((req, res) => {
      received.path = req.url;
      req.on('data', (chunk) => (received.body += chunk));
      req.on('end', () => respond(res));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.CHROME_API_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await broker.start();
  });
  afterAll(async () => {
    await broker.stop();
    await new Promise((resolve) => server.close(resolve));
    process.env.CHROME_API_ENDPOINT = originalEndpoint;
    global.fetch = originalFetch;
  });
  beforeEach(() => {
    received = { body: '' };
    respond = (res) => res.end(JSON.stringify({ images: ['a', 'b'] }));
  });

  it('runs the items through one browserless function', async () => {
    await broker.call('screenshot.batch', { url, items });

    expect(received.path).toBe('/function');
    expect(JSON.parse(received.body).context).toEqual({
      url,
      items,
      width: 1280,
      height: 720,
      quality: 75,
      readyTimeout: 120000,
    });
  });

  it('returns the images in item order', async () => {
    await expect(broker.call('screenshot.batch', { url, items })).resolves.toEqual({
      images: ['a', 'b'],
    });
  });

  it('does not depend on fetch, whose 300 s header wait a long batch outlasts', async () => {
    global.fetch = (() => Promise.reject(new Error('fetch must not be used'))) as typeof fetch;

    await expect(broker.call('screenshot.batch', { url, items })).resolves.toEqual({
      images: ['a', 'b'],
    });
  });

  it('rejects when browserless fails', async () => {
    respond = (res) => {
      res.statusCode = 400;
      res.end('Waiting for selector `body[data-batch-ready="true"]` failed');
    };

    await expect(broker.call('screenshot.batch', { url, items })).rejects.toThrow('400');
  });

  it('keeps the answer of browserless, which can quote the url and its token, out of the error', async () => {
    respond = (res) => {
      res.statusCode = 400;
      res.end(`net::ERR_FAILED at ${url}&auth=token`);
    };

    await expect(broker.call('screenshot.batch', { url, items })).rejects.not.toThrow('auth=token');
  });

  it('rejects an empty item list', async () => {
    await expect(broker.call('screenshot.batch', { url, items: [] })).rejects.toBeInstanceOf(
      Errors.ValidationError,
    );
  });

  it('caps how long one step may wait', async () => {
    await expect(
      broker.call('screenshot.batch', { url, items, readyTimeout: 3600000 }),
    ).rejects.toBeInstanceOf(Errors.ValidationError);
  });

  it('refuses a step wait below a second', async () => {
    await expect(
      broker.call('screenshot.batch', { url, items, readyTimeout: 0 }),
    ).rejects.toBeInstanceOf(Errors.ValidationError);
  });
});

describe('screenshot through the gateway', () => {
  const originalPort = process.env.PORT;
  const originalFetch = global.fetch;
  let broker: ServiceBroker;
  let gateway: string;
  let browserlessBody = '';

  beforeAll(async () => {
    process.env.PORT = '0';
    global.fetch = jest.fn(async (_url: unknown, init?: { body?: unknown }) => {
      browserlessBody = String(init?.body);
      return {
        status: 200,
        statusText: 'OK',
        headers: { get: () => 'image/jpeg' },
        body: { getReader: () => ({ read: async () => ({ done: true }) }) },
      };
    }) as unknown as typeof fetch;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { default: ApiService } = require('./api.service');
    broker = new ServiceBroker({ logger: false });
    broker.createService(ScreenshotService);
    const api = broker.createService(ApiService) as unknown as { server: Server };
    await broker.start();
    gateway = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}/tools`;
    // autoAliases builds the routes a moment after the services start.
    for (let tries = 0; tries < 50; tries += 1) {
      const aliases: Array<{ fullPath: string }> = await broker.call('api.listAliases');
      if (aliases.some(({ fullPath }) => fullPath === '/tools/screenshot')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
  afterAll(async () => {
    await broker.stop();
    process.env.PORT = originalPort;
    global.fetch = originalFetch;
  });

  it('takes a map url too long for a query string in a POST body', async () => {
    const ids = Array.from({ length: 8000 }, (_, index) => 100000 + index);
    const url = `https://maps.example.test/rusys?screenshot=1&informationalForm=${encodeURIComponent(
      JSON.stringify({ $in: ids }),
    )}`;

    const response = await postJson(
      `${gateway}/screenshot`,
      { url, waitFor: '#image-canvas-0', type: 'jpeg', quality: 75 },
      10000,
    );
    response.resume();

    expect(url.length).toBeGreaterThan(60000);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(browserlessBody).url).toBe(url);
  });
});
