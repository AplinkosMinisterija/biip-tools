import { Errors, ServiceBroker } from 'moleculer';
import ScreenshotService from './screenshot.service';

describe('screenshot.batch', () => {
  const broker = new ServiceBroker({ logger: false });
  broker.createService(ScreenshotService);
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;
  const url = 'https://maps.example.test/rusys?screenshot=1&batch=1&place=1';
  const items = [{ place: 1 }, { place: 2 }];

  beforeAll(() => broker.start());
  afterAll(async () => {
    global.fetch = originalFetch;
    await broker.stop();
  });
  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ images: ['a', 'b'] }),
      text: async () => '',
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('runs the items through one browserless function', async () => {
    await broker.call('screenshot.batch', { url, items });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [endpoint, init] = fetchMock.mock.calls[0];
    expect(endpoint).toMatch(/\/function$/);
    expect(JSON.parse(init.body).context).toEqual({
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

  it('rejects when browserless fails', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => 'Waiting for selector `body[data-batch-ready="true"]` failed',
    });

    await expect(broker.call('screenshot.batch', { url, items })).rejects.toThrow('400');
  });

  it('rejects an empty item list', async () => {
    await expect(broker.call('screenshot.batch', { url, items: [] })).rejects.toBeInstanceOf(
      Errors.ValidationError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
