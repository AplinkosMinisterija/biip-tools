import { EventEmitter } from 'events';
import { ServiceBroker } from 'moleculer';

const page = { goto: jest.fn(), createPDFStream: jest.fn() };
const browser = { newPage: jest.fn(async () => page), close: jest.fn(async () => undefined) };
const connect = jest.fn(async () => browser);
jest.mock('puppeteer', () => ({ __esModule: true, default: { connect } }));

import PdfService from './pdf.service';

describe('pdf.create', () => {
  const broker = new ServiceBroker({ logger: false });
  broker.createService(PdfService);
  const url = 'https://rusys.example.test/jobs/requests/1/html';

  beforeAll(() => broker.start());
  afterAll(() => broker.stop());
  beforeEach(() => {
    jest.clearAllMocks();
    page.goto.mockResolvedValue(undefined);
    page.createPDFStream.mockResolvedValue(new EventEmitter());
  });

  it("connects with a protocol timeout longer than browserless's default", async () => {
    await broker.call('pdf.create', { url });

    const [{ browserWSEndpoint, protocolTimeout }] = connect.mock.calls[0] as unknown as [
      { browserWSEndpoint: string; protocolTimeout: number },
    ];
    expect(protocolTimeout).toBeGreaterThan(180000);
    expect(Number(new URL(browserWSEndpoint).searchParams.get('timeout'))).toBeGreaterThanOrEqual(
      protocolTimeout,
    );
  });

  it("navigates and prints with today's options", async () => {
    await broker.call('pdf.create', { url, footer: '<b>1</b>' });

    expect(page.goto).toHaveBeenCalledWith(url, { waitUntil: 'networkidle0', timeout: 600000 });
    expect(page.createPDFStream).toHaveBeenCalledWith(
      expect.objectContaining({
        width: '877px',
        height: '620px',
        headerTemplate: '<span></span>',
        footerTemplate: '<b>1</b>',
        displayHeaderFooter: true,
        format: 'A4',
        landscape: false,
        margin: { top: '50px', left: '50px', right: '50px', bottom: '50px' },
      }),
    );
  });

  it('closes the browser when navigation fails', async () => {
    page.goto.mockRejectedValue(new Error('Navigation timeout of 600000 ms exceeded'));

    await expect(broker.call('pdf.create', { url })).rejects.toThrow('Navigation timeout');
    expect(browser.close).toHaveBeenCalled();
  });

  it('closes the browser once the pdf has been streamed', async () => {
    const stream = new EventEmitter();
    page.createPDFStream.mockResolvedValue(stream);

    await broker.call('pdf.create', { url });
    expect(browser.close).not.toHaveBeenCalled();
    stream.emit('end');
    expect(browser.close).toHaveBeenCalled();
  });

  it('closes the browser when the stream is destroyed before it ends', async () => {
    const stream = new EventEmitter();
    page.createPDFStream.mockResolvedValue(stream);

    await broker.call('pdf.create', { url });
    stream.emit('close');
    expect(browser.close).toHaveBeenCalled();
  });
});
