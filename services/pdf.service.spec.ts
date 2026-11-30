import { EventEmitter } from 'events';
import { existsSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { Readable } from 'stream';
import { Errors, ServiceBroker } from 'moleculer';

const page = { goto: jest.fn(), createPDFStream: jest.fn(), setContent: jest.fn(), pdf: jest.fn() };
const browser = { newPage: jest.fn(async () => page), close: jest.fn(async () => undefined) };
const connect = jest.fn(async () => browser);
jest.mock('puppeteer', () => ({ __esModule: true, default: { connect } }));

const openSource = jest.fn();
const run = jest.fn();
jest.mock('../utils/vector-export', () => ({
  allowedSourceHosts: () => ['minio.test'],
  openSource: (url: string) => openSource(url),
  run: (command: string, args: string[]) => run(command, args),
}));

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

  it('refuses to print a page that answered with an error', async () => {
    page.goto.mockResolvedValue({ ok: () => false, status: () => 404 });

    await expect(broker.call('pdf.create', { url })).rejects.toThrow('404');
    expect(page.createPDFStream).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalled();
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

describe('pdf.merge', () => {
  const broker = new ServiceBroker({ logger: false });
  broker.createService(PdfService);
  const parts = ['http://minio.test/a.pdf?sig=1', 'http://minio.test/b.pdf?sig=2'];
  let pages: { merged: number; numbers: number };

  beforeAll(() => broker.start());
  afterAll(() => broker.stop());
  beforeEach(() => {
    jest.clearAllMocks();
    pages = { merged: 3, numbers: 3 };
    openSource.mockImplementation(async () => Readable.from([Buffer.from('%PDF-1.7')]));
    run.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === '--show-npages')
        return `${args[1].endsWith('numbers.pdf') ? pages.numbers : pages.merged}\n`;
      if (args.includes('--overlay')) writeFileSync(args[args.length - 1], '%PDF-1.7 final');
      return '';
    });
  });

  const merge = (extra: object = {}) =>
    broker.call('pdf.merge', {
      parts,
      footer: '<b>n</b>',
      ...extra,
    }) as Promise<NodeJS.ReadableStream>;
  const qpdfCalls = () => run.mock.calls.map(([, args]) => args as string[]);

  it('joins the parts in order with qpdf', async () => {
    await merge();

    expect(qpdfCalls()[0]).toEqual([
      '--empty',
      '--pages',
      expect.stringMatching(/part-0\.pdf$/),
      expect.stringMatching(/part-1\.pdf$/),
      '--',
      expect.stringMatching(/merged\.pdf$/),
    ]);
  });

  it('prints as many numbered pages as the joined PDF has', async () => {
    await merge();

    expect((page.setContent.mock.calls[0][0] as string).match(/<div><\/div>/g)).toHaveLength(3);
    expect(page.pdf).toHaveBeenCalledWith(
      expect.objectContaining({
        footerTemplate: '<b>n</b>',
        displayHeaderFooter: true,
        path: expect.stringMatching(/numbers\.pdf$/),
      }),
    );
  });

  it('overlays the numbers on the joined PDF', async () => {
    await merge();

    expect(qpdfCalls()).toContainEqual([
      expect.stringMatching(/merged\.pdf$/),
      '--overlay',
      expect.stringMatching(/numbers\.pdf$/),
      '--',
      expect.stringMatching(/final\.pdf$/),
    ]);
  });

  it('refuses to save a PDF whose numbers do not line up with its pages', async () => {
    pages.numbers = 4;

    await expect(merge()).rejects.toThrow('page');
  });

  it('refuses a part from a host that is not allowed, before downloading anything', async () => {
    await expect(
      broker.call('pdf.merge', { parts: ['http://evil.test/x.pdf'], footer: '' }),
    ).rejects.toBeInstanceOf(Errors.MoleculerClientError);
    expect(openSource).not.toHaveBeenCalled();
  });

  it('removes its temp files once the PDF has been read', async () => {
    const stream = await merge();
    const dir = dirname(qpdfCalls()[0][5]);
    expect(existsSync(dir)).toBe(true);

    await new Promise((resolve) => {
      stream.on('close', resolve);
      stream.resume();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(dir)).toBe(false);
  });

  it('refuses a part that is not a PDF', async () => {
    openSource.mockImplementation(async () => Readable.from([Buffer.from('<html>error</html>')]));

    await expect(merge()).rejects.toThrow('not a PDF');
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a part larger than the limit', async () => {
    process.env.PDF_MERGE_MAX_BYTES = '16';
    openSource.mockImplementation(async () =>
      Readable.from([Buffer.from('%PDF-1.7 ' + 'x'.repeat(64))]),
    );

    await expect(merge()).rejects.toThrow('more than');
    delete process.env.PDF_MERGE_MAX_BYTES;
  });

  it('refuses parts that fit the limit one by one but not together', async () => {
    process.env.PDF_MERGE_MAX_BYTES = '30';
    openSource.mockImplementation(async () =>
      Readable.from([Buffer.from('%PDF-1.7 ' + 'x'.repeat(10))]),
    );

    await expect(merge()).rejects.toThrow('more than');
    expect(openSource).toHaveBeenCalledTimes(2);
    delete process.env.PDF_MERGE_MAX_BYTES;
  });

  it('removes the parts once they are joined, before numbering', async () => {
    await merge();

    const [joinCall] = qpdfCalls();
    expect(existsSync(joinCall[2])).toBe(false);
    expect(existsSync(joinCall[3])).toBe(false);
  });

  it.each(['0', 'abc', '200001'])('refuses a joined PDF reporting %s pages', async (count) => {
    run.mockImplementation(async (_command: string, args: string[]) =>
      args[0] === '--show-npages' ? `${count}\n` : '',
    );

    await expect(merge()).rejects.toThrow('pages');
    expect(page.pdf).not.toHaveBeenCalled();
  });
});
