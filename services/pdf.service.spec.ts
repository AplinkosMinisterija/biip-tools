import { EventEmitter } from 'events';
import { existsSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { PassThrough, Readable } from 'stream';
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

const mockAppended: string[] = [];
const mockPartPages = (path: string) => mockPages[Number(/part-(\d+)-/.exec(path)?.[1])];
let mockPages: number[] = [];
jest.mock('../utils/pdf-concat', () => ({
  PdfConcatenator: jest.fn().mockImplementation((out: PassThrough) => {
    const concatenator = {
      pageCount: 0,
      append: jest.fn(async (path: string) => {
        mockAppended.push(path);
        concatenator.pageCount += mockPartPages(path);
      }),
      finish: jest.fn(async () => {
        out.write('%PDF joined %%EOF');
      }),
    };
    return concatenator;
  }),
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
  const layout = { margin: { top: 50, bottom: 50, left: 50, right: 50 } };
  let html: string[];
  let extraNumberPages: number;

  beforeAll(() => broker.start());
  afterAll(() => broker.stop());
  beforeEach(() => {
    jest.clearAllMocks();
    mockAppended.length = 0;
    mockPages = [3, 2];
    html = [];
    extraNumberPages = 0;
    openSource.mockImplementation(async () => Readable.from([Buffer.from('%PDF-1.7')]));
    page.setContent.mockImplementation(async (content: string) => html.push(content));
    page.pdf.mockImplementation(async ({ path }: { path: string }) => writeFileSync(path, '%PDF'));
    run.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === '--show-npages') {
        const file = args[1];
        if (/numbers-\d+\.pdf$/.test(file)) {
          const printed = html[html.length - 1].match(/class="page"/g)?.length ?? 0;
          return `${printed + extraNumberPages}\n`;
        }
        const index = Number(/(?:count-|part-)(\d+)/.exec(file)?.[1]);
        return `${mockPages[index]}\n`;
      }
      writeFileSync(args[args.length - 1], '%PDF');
      return '';
    });
  });

  const merge = (extra: object = {}) =>
    broker.call('pdf.merge', {
      parts,
      footer:
        '<style>b{}</style><div>Nr. 7 <span class="pageNumber"></span>/<span class="totalPages"></span></div>',
      ...layout,
      ...extra,
    }) as Promise<NodeJS.ReadableStream>;
  const read = async (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks).toString('latin1');
  };
  const numbersOn = (content: string) =>
    [...content.matchAll(/pageNumber">(\d+)<\/span>\/<span class="totalPages">(\d+)</g)].map(
      ([, number, total]) => `${number}/${total}`,
    );

  it('writes each page its number where the footer would, counting on from the parts before', async () => {
    await read(await merge());

    expect(html.map(numbersOn)).toEqual([
      ['1/5', '2/5', '3/5'],
      ['4/5', '5/5'],
    ]);
    expect(page.pdf).toHaveBeenCalledWith(
      expect.objectContaining({
        displayHeaderFooter: false,
        margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' },
      }),
    );
  });

  it('prints the numbers of a long part a few hundred pages at a time', async () => {
    mockPages = [1200, 1];
    await read(await merge());

    expect(html.slice(0, 3).map((content) => numbersOn(content).length)).toEqual([500, 500, 200]);
    expect(numbersOn(html[1])[0]).toBe('501/1201');
    expect(run.mock.calls.map(([, args]) => args as string[])).toContainEqual([
      '--empty',
      '--pages',
      expect.stringMatching(/numbers-0\.pdf$/),
      expect.stringMatching(/numbers-500\.pdf$/),
      expect.stringMatching(/numbers-1000\.pdf$/),
      '--',
      expect.stringMatching(/numbers\.pdf$/),
    ]);
  });

  it('overlays the numbers on each part and joins the parts in order', async () => {
    const joined = await read(await merge());

    expect(mockAppended).toEqual([
      expect.stringMatching(/part-0-.*numbered\.pdf$/),
      expect.stringMatching(/part-1-.*numbered\.pdf$/),
    ]);
    expect(run.mock.calls.map(([, args]) => args as string[])).toContainEqual([
      '--object-streams=disable',
      expect.stringMatching(/part-0-.*part\.pdf$/),
      '--overlay',
      expect.stringMatching(/numbers-0\.pdf$/),
      '--',
      expect.stringMatching(/numbered\.pdf$/),
    ]);
    expect(joined).toContain('%%EOF');
  });

  it('refuses a layout it has no number placement for, before downloading anything', async () => {
    await expect(merge({ margin: { bottom: 40, right: 50 } })).rejects.toThrow('margins');
    expect(openSource).not.toHaveBeenCalled();
  });

  it('refuses a footer longer than any page footer, as each page of the numbers copies it', async () => {
    await expect(merge({ footer: 'x'.repeat(20001) })).rejects.toBeInstanceOf(
      Errors.ValidationError,
    );
    expect(openSource).not.toHaveBeenCalled();
  });

  it('refuses a part from a host that is not allowed, before downloading anything', async () => {
    await expect(
      broker.call('pdf.merge', { parts: ['http://evil.test/x.pdf'], footer: '', ...layout }),
    ).rejects.toBeInstanceOf(Errors.MoleculerClientError);
    expect(openSource).not.toHaveBeenCalled();
  });

  it('refuses a part that is not a PDF before it starts answering', async () => {
    openSource.mockImplementation(async () => Readable.from([Buffer.from('<html>error</html>')]));

    await expect(merge()).rejects.toThrow('not a PDF');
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

  it.each([0, Number.NaN, 200001])('refuses a part reporting %s pages', async (count) => {
    mockPages = [count, 2];

    await expect(merge()).rejects.toThrow('pages');
    expect(page.pdf).not.toHaveBeenCalled();
  });

  it('refuses more than 200,000 pages in all', async () => {
    mockPages = [150000, 60000];

    await expect(merge()).rejects.toThrow('out of range');
    expect(page.pdf).not.toHaveBeenCalled();
  });

  it('breaks the answer, not a clean end, when numbers do not line up with a part', async () => {
    extraNumberPages = 1;

    await expect(read(await merge())).rejects.toThrow('page numbers');
  });

  it('breaks the answer when a part fails while it is being joined', async () => {
    page.pdf.mockRejectedValue(new Error('chrome died'));

    await expect(read(await merge())).rejects.toThrow('chrome died');
  });

  it('removes its temp files once the PDF is written', async () => {
    await read(await merge());
    const dir = dirname((run.mock.calls[0][1] as string[])[1]);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(existsSync(dir)).toBe(false);
  });
});
