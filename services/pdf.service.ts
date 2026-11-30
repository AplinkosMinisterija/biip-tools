'use strict';

import moleculer, { Context } from 'moleculer';
import { Action, Service } from 'moleculer-decorators';
import { createReadStream, createWriteStream, promises as fsp } from 'fs';
import { Errors } from 'moleculer';
import { tmpdir } from 'os';
import { join } from 'path';
import puppeteer, { Browser, PDFOptions } from 'puppeteer';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { allowedSourceHosts, openSource, run } from '../utils/vector-export';

// browserless's own /pdf runs puppeteer with a fixed 180 s protocol timeout, too short for a large print.
const PDF_TIMEOUT_MS = 30 * 60 * 1000;

interface PdfLayout {
  height: number;
  width: number;
  footer: string;
  header: string;
  landscape: boolean;
  margin?: { top?: number; bottom?: number; left?: number; right?: number };
}

function pdfOptions({ height, width, margin, footer, header, landscape }: PdfLayout): PDFOptions {
  return {
    width: `${height}px`,
    height: `${width}px`,
    timeout: PDF_TIMEOUT_MS,
    headerTemplate: header,
    footerTemplate: footer,
    displayHeaderFooter: true,
    format: 'A4',
    landscape: !!landscape,
    margin: {
      top: `${margin?.top || 50}px`,
      left: `${margin?.left || 50}px`,
      right: `${margin?.right || 50}px`,
      bottom: `${margin?.bottom || 50}px`,
    },
  };
}

function connectBrowser(): Promise<Browser> {
  const wsEndpoint = process.env.CHROME_WS_ENDPOINT || 'ws://localhost:9321';
  return puppeteer.connect({
    browserWSEndpoint: `${wsEndpoint}?timeout=${PDF_TIMEOUT_MS}`,
    protocolTimeout: PDF_TIMEOUT_MS,
  });
}

const MAX_MERGED_PAGES = 200_000;

async function countPages(path: string) {
  const pages = Number((await run('qpdf', ['--show-npages', path])).trim());
  if (!Number.isInteger(pages) || pages < 1 || pages > MAX_MERGED_PAGES) {
    throw new Errors.MoleculerError(
      `a PDF of ${pages} pages is out of range`,
      422,
      'PDF_PAGES_OUT_OF_RANGE',
    );
  }
  return pages;
}

// One budget for the whole merge, so many parts cannot each spend it; a request of every prod place joins to ~20 GB.
function maxMergeBytes() {
  return Number(process.env.PDF_MERGE_MAX_BYTES) || 32 * 1024 ** 3;
}

async function downloadPart(url: string, path: string, budget: { remaining: number }) {
  let head = Buffer.alloc(0);
  const checked = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      budget.remaining -= chunk.length;
      if (head.length < 5) head = Buffer.concat([head, chunk]).subarray(0, 5);
      if (head.length >= 5 && head.toString('latin1') !== '%PDF-') {
        return done(new Errors.MoleculerError('a part is not a PDF', 422, 'PART_NOT_PDF'));
      }
      if (budget.remaining < 0) {
        return done(
          new Errors.MoleculerError(
            `the parts are more than ${maxMergeBytes()} bytes`,
            413,
            'PARTS_TOO_LARGE',
          ),
        );
      }
      done(null, chunk);
    },
  });
  await pipeline(await openSource(url), checked, createWriteStream(path));
}

// Chrome numbers pages per print, so a joined PDF gets its numbers from one print of blank pages.
async function printPageNumbers(pageCount: number, layout: PdfLayout, path: string) {
  const blankPages = '<div></div>'.repeat(pageCount);
  const browser = await connectBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent(
      `<!DOCTYPE html><html><head><style>div{break-after:page;height:1px}div:last-child{break-after:auto}</style></head><body>${blankPages}</body></html>`,
    );
    await page.pdf({ ...pdfOptions(layout), path });
  } finally {
    await browser.close().catch(() => undefined);
  }
}

const LAYOUT_PARAMS = {
  height: {
    type: 'number',
    convert: true,
    optional: true,
    $$t: 'Height of browser viewport',
    max: 4000,
    default: 877,
  },
  width: {
    type: 'number',
    convert: true,
    optional: true,
    $$t: 'Width of browser viewport',
    max: 4000,
    default: 620,
  },
  footer: {
    type: 'string',
    convert: true,
    optional: true,
    $$t: 'Footer template for page',
    default: '<span></span>',
  },
  header: {
    type: 'string',
    convert: true,
    optional: true,
    $$t: 'Header template for page',
    default: '<span></span>',
  },
  margin: {
    type: 'object',
    props: {
      top: {
        type: 'number',
        default: 50,
        convert: true,
        optional: true,
      },
      bottom: {
        type: 'number',
        default: 50,
        convert: true,
        optional: true,
      },
      left: {
        type: 'number',
        default: 50,
        convert: true,
        optional: true,
      },
      right: {
        type: 'number',
        default: 50,
        convert: true,
        optional: true,
      },
    },
    convert: true,
    optional: true,
    $$t: 'Margins in pixels',
  },
  landscape: {
    type: 'boolean',
    default: false,
    convert: true,
    optional: true,
    $$t: 'Render the PDF in landscape orientation',
  },
};

@Service({
  name: 'pdf',
})
export default class PdfService extends moleculer.Service {
  @Action({
    openapi: {
      summary: 'Generates a PDF of the page with the print CSS media type.',
      responses: {
        '200': {
          description: '',
          content: {
            'application/pdf': {
              schema: {
                type: 'string',
                format: 'binary',
              },
            },
          },
        },
      },
    },
    params: {
      url: {
        type: 'url',
        $$t: 'Content URL',
      },
      ...LAYOUT_PARAMS,
    },
    rest: ['POST /'],
    timeout: 0,
  })
  async create(
    ctx: Context<
      {
        url: string;
        height: number;
        width: number;
        footer: string;
        header: string;
        landscape: boolean;
        margin?: {
          top?: number;
          bottom?: number;
          left?: number;
          right?: number;
        };
      },
      {
        $responseType: string;
        $statusCode: number;
        $statusMessage: string;
      }
    >,
  ) {
    const { url } = ctx.params;
    const browser = await connectBrowser();
    const close = () => browser.close().catch(() => undefined);

    try {
      const page = await browser.newPage();
      const response = await page.goto(url, { waitUntil: 'networkidle0', timeout: 600000 });
      // Chrome prints an error page like any other, and it would be saved as the document.
      if (response && !response.ok()) {
        throw new Errors.MoleculerError(
          `the page to print answered ${response.status()}`,
          502,
          'PDF_PAGE_FAILED',
        );
      }
      const stream = await page.createPDFStream(pdfOptions(ctx.params));
      stream.once('end', close);
      stream.once('error', close);
      stream.once('close', close);
      ctx.meta.$responseType = 'application/pdf';
      return stream;
    } catch (err) {
      await close();
      throw err;
    }
  }

  @Action({
    params: {
      parts: { type: 'array', min: 1, max: 1000, items: { type: 'url' } },
      ...LAYOUT_PARAMS,
    },
    rest: ['POST /merge'],
    timeout: 0,
  })
  async merge(ctx: Context<PdfLayout & { parts: string[] }, { $responseType: string }>) {
    const { parts } = ctx.params;
    for (const url of parts) {
      const host = new URL(url).host.toLowerCase();
      if (!allowedSourceHosts().includes(host)) {
        // The host, never the url: a rejected url carries a signature.
        throw new Errors.MoleculerClientError(
          `part host "${host}" is not allowed`,
          422,
          'PART_HOST_NOT_ALLOWED',
        );
      }
    }

    const dir = await fsp.mkdtemp(join(tmpdir(), 'pdf-merge-'));
    const cleanup = () => fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);

    try {
      const files = parts.map((_, index) => join(dir, `part-${index}.pdf`));
      const budget = { remaining: maxMergeBytes() };
      for (const [index, url] of parts.entries()) {
        await downloadPart(url, files[index], budget);
      }

      const merged = join(dir, 'merged.pdf');
      await run('qpdf', ['--empty', '--pages', ...files, '--', merged]);
      await Promise.all(files.map((file) => fsp.rm(file)));
      const pageCount = await countPages(merged);

      const numbers = join(dir, 'numbers.pdf');
      await printPageNumbers(pageCount, ctx.params, numbers);
      const numberedPages = await countPages(numbers);
      if (numberedPages !== pageCount) {
        throw new Errors.MoleculerError(
          `page numbers cover ${numberedPages} pages of ${pageCount}`,
          500,
          'PDF_PAGE_NUMBERS_MISMATCH',
        );
      }

      const final = join(dir, 'final.pdf');
      await run('qpdf', [merged, '--overlay', numbers, '--', final]);

      const stream = createReadStream(final);
      stream.once('close', cleanup);
      ctx.meta.$responseType = 'application/pdf';
      return stream;
    } catch (err) {
      await cleanup();
      throw err;
    }
  }
}
