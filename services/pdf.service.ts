'use strict';

import moleculer, { Context } from 'moleculer';
import { Action, Service } from 'moleculer-decorators';
import { createWriteStream, promises as fsp } from 'fs';
import { Errors } from 'moleculer';
import { tmpdir } from 'os';
import { join } from 'path';
import puppeteer, { Browser, PDFOptions } from 'puppeteer';
import { PassThrough, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { PdfConcatenator } from '../utils/pdf-concat';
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

// Measured against Chrome 121's footer frame on an A4 page with 50px margins: text placed here lands on the footer's pixels.
const NUMBERS_LAYOUT = {
  margin: 50,
  pageHeightPx: 1123,
  topPx: 1076.65,
  shiftPx: 0.34375,
  font: 'Ubuntu',
};
// A print takes time that grows faster than its length, so numbers print a few hundred pages at a time.
const NUMBERS_PER_PRINT = 500;
const PAGE_NUMBER = '<span class="pageNumber"></span>';
const TOTAL_PAGES = '<span class="totalPages"></span>';

function assertNumbersLayout({ margin, landscape }: PdfLayout) {
  if (
    landscape ||
    margin?.bottom !== NUMBERS_LAYOUT.margin ||
    margin?.right !== NUMBERS_LAYOUT.margin
  ) {
    throw new Errors.MoleculerClientError(
      'page numbers are placed only on portrait A4 with 50px bottom and right margins',
      422,
      'PDF_MERGE_LAYOUT',
    );
  }
}

// The footer's own markup, numbers written in: Chrome fills the same spans, so each run of text matches.
function numbersHtml(footer: string, first: number, count: number, total: number) {
  const styleEnd = footer.lastIndexOf('</style>');
  const at = styleEnd < 0 ? 0 : styleEnd + '</style>'.length;
  const { margin, pageHeightPx, topPx, shiftPx, font } = NUMBERS_LAYOUT;
  const pages = Array.from({ length: count }, (_, index) => {
    const markup = footer
      .slice(at)
      .replace(PAGE_NUMBER, `<span class="pageNumber">${first + index}</span>`)
      .replace(TOTAL_PAGES, `<span class="totalPages">${total}</span>`);
    return `<div class="page"><div class="n">${markup}</div></div>`;
  });
  const style =
    `html,body{margin:0;padding:0}` +
    `.page{position:relative;height:${pageHeightPx}px;overflow:hidden;break-after:page}` +
    `.page:last-child{break-after:auto}` +
    `.n{position:absolute;left:-${shiftPx}px;right:${shiftPx}px;top:${topPx}px;height:${margin}px;display:flex;align-items:center}` +
    `.n,.n *{font-family:${font}}`;
  return `<!DOCTYPE html><html><head>${footer.slice(
    0,
    at,
  )}<style>${style}</style></head><body>${pages.join('')}</body></html>`;
}

async function printNumbers(layout: PdfLayout, html: string, path: string) {
  const browser = await connectBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    await page.pdf({
      ...pdfOptions(layout),
      displayHeaderFooter: false,
      margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' },
      path,
    });
  } finally {
    await browser.close().catch(() => undefined);
  }
}

// Chrome numbers pages per print, so a part gets its place in the whole written into each page.
async function numberPart(
  layout: PdfLayout,
  part: string,
  first: number,
  count: number,
  total: number,
) {
  const prints: string[] = [];
  for (let from = 0; from < count; from += NUMBERS_PER_PRINT) {
    const length = Math.min(NUMBERS_PER_PRINT, count - from);
    const print = `${part}.numbers-${from}.pdf`;
    await printNumbers(layout, numbersHtml(layout.footer, first + from, length, total), print);
    const printed = await countPages(print);
    if (printed !== length) {
      throw new Errors.MoleculerError(
        `page numbers cover ${printed} pages of ${length}`,
        500,
        'PDF_PAGE_NUMBERS_MISMATCH',
      );
    }
    prints.push(print);
  }

  const numbers = prints.length === 1 ? prints[0] : `${part}.numbers.pdf`;
  if (prints.length > 1) await run('qpdf', ['--empty', '--pages', ...prints, '--', numbers]);
  const numbered = `${part}.numbered.pdf`;
  // Object by object is how PdfConcatenator reads a part.
  await run('qpdf', ['--object-streams=disable', part, '--overlay', numbers, '--', numbered]);
  return numbered;
}

async function writeMerged(
  layout: PdfLayout,
  parts: string[],
  pageCounts: number[],
  dir: string,
  out: PassThrough,
) {
  const total = pageCounts.reduce((sum, count) => sum + count, 0);
  const concatenator = new PdfConcatenator(out);
  const budget = { remaining: maxMergeBytes() };
  let first = 1;
  for (const [index, url] of parts.entries()) {
    const partDir = await fsp.mkdtemp(join(dir, `part-${index}-`));
    const part = join(partDir, 'part.pdf');
    await downloadPart(url, part, budget);
    if ((await countPages(part)) !== pageCounts[index]) {
      throw new Errors.MoleculerError('a part changed while merging', 409, 'PART_CHANGED');
    }
    await concatenator.append(await numberPart(layout, part, first, pageCounts[index], total));
    await fsp.rm(partDir, { recursive: true, force: true });
    first += pageCounts[index];
  }
  if (concatenator.pageCount !== total) {
    throw new Errors.MoleculerError(
      `the joined PDF has ${concatenator.pageCount} pages of ${total}`,
      500,
      'PDF_PAGE_COUNT_MISMATCH',
    );
  }
  await concatenator.finish();
  out.end();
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
    max: 20000,
    $$t: 'Footer template for page',
    default: '<span></span>',
  },
  header: {
    type: 'string',
    convert: true,
    optional: true,
    max: 20000,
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

    assertNumbersLayout(ctx.params);

    const dir = await fsp.mkdtemp(join(tmpdir(), 'pdf-merge-'));
    const cleanup = () => fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);

    // Counted first, as every page shows the total; each part is then fetched again, so disk holds one part.
    const pageCounts: number[] = [];
    try {
      const budget = { remaining: maxMergeBytes() };
      for (const [index, url] of parts.entries()) {
        const part = join(dir, `count-${index}.pdf`);
        await downloadPart(url, part, budget);
        pageCounts.push(await countPages(part));
        await fsp.rm(part);
      }
      const total = pageCounts.reduce((sum, count) => sum + count, 0);
      if (total > MAX_MERGED_PAGES) {
        throw new Errors.MoleculerError(
          `a PDF of ${total} pages is out of range`,
          422,
          'PDF_PAGES_OUT_OF_RANGE',
        );
      }
    } catch (err) {
      await cleanup();
      throw err;
    }

    const out = new PassThrough();
    writeMerged(ctx.params, parts, pageCounts, dir, out)
      .catch((err: Error) => out.destroy(err))
      .finally(cleanup);
    ctx.meta.$responseType = 'application/pdf';
    return out;
  }
}
