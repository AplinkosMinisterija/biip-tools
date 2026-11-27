'use strict';

import moleculer, { Context } from 'moleculer';
import { Action, Service } from 'moleculer-decorators';
import puppeteer from 'puppeteer';

// browserless's own /pdf runs puppeteer with a fixed 180 s protocol timeout, too short for a large print.
const PDF_TIMEOUT_MS = 30 * 60 * 1000;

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
    const wsEndpoint = process.env.CHROME_WS_ENDPOINT || 'ws://localhost:9321';

    const { url, height, width, margin, footer, header, landscape } = ctx.params;

    const options: any = {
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

    const browser = await puppeteer.connect({
      browserWSEndpoint: `${wsEndpoint}?timeout=${PDF_TIMEOUT_MS}`,
      protocolTimeout: PDF_TIMEOUT_MS,
    });
    const close = () => browser.close().catch(() => undefined);

    try {
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: 'networkidle0', timeout: 600000 });
      const stream = await page.createPDFStream(options);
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
}
