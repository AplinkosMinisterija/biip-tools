'use strict';

import moleculer, { Context, Errors } from 'moleculer';
import { Action, Service } from 'moleculer-decorators';
import { IMAGE_FILE_EXTENTIONS } from '../types';
import { postJson, readText, toReadableStream } from '../utils';

// Runs in browserless: the url selects items[0], and the page's __screenshotBatch.show switches to the rest.
const BATCH_FUNCTION = `module.exports = async ({ page, context }) => {
  const { url, items, width, height, quality, readyTimeout } = context;
  await page.setViewport({ width, height });
  await page.goto(url, { waitUntil: 'networkidle0', timeout: readyTimeout });
  await page.waitForSelector('body[data-batch-ready="true"]', { timeout: readyTimeout });
  const shoot = () => page.screenshot({ type: 'jpeg', quality, encoding: 'base64' });
  const images = [await shoot()];
  for (const item of items.slice(1)) {
    await page.evaluate((next) => window.__screenshotBatch.show(next), item);
    await page.waitForNetworkIdle({ idleTime: 500, timeout: readyTimeout });
    images.push(await shoot());
  }
  return { data: { images }, type: 'application/json' };
};`;

// browserless ends a session after CONNECTION_TIMEOUT (600 s), so an answer later than this never comes.
const BATCH_DEADLINE_MS = 11 * 60 * 1000;
const BATCH_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

@Service({
  name: 'screenshot',
})
export default class ScreenshotService extends moleculer.Service {
  @Action({
    openapi: {
      summary:
        'Creates a new PNG or JPEG image using the supplied JSON body for parameters, and returns the screenshot.',
      responses: {
        '200': {
          description: '',
          content: {
            'image/png': {
              schema: {
                type: 'string',
                format: 'binary',
              },
            },
            'image/jpeg': {
              schema: {
                type: 'string',
                format: 'binary',
              },
            },
            'text/plain; charset=utf-8': {
              schema: {
                type: 'string',
                format: 'base64',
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
      encoding: {
        type: 'string',
        optional: true,
        default: 'binary',
        $$t: 'Returns image (binary) or string (base64)',
        enum: ['binary', 'base64'],
      },
      waitFor: {
        type: 'string',
        optional: true,
        convert: true,
        positive: true,
        $$t: 'Time or document selector before making screenshot',
      },
      height: {
        type: 'number',
        convert: true,
        optional: true,
        $$t: 'Height of browser viewport',
        max: 4000,
        default: 720,
      },
      width: {
        type: 'number',
        convert: true,
        optional: true,
        $$t: 'Width of browser viewport',
        max: 4000,
        default: 1280,
      },
      quality: {
        type: 'number',
        convert: true,
        $$t: 'Quality for jpeg',
        optional: true,
        default: 80,
        min: 0,
        max: 100,
      },
      type: {
        type: 'string',
        default: 'jpeg',
        $$t: 'Image format',
        enum: Object.keys(IMAGE_FILE_EXTENTIONS),
      },
      fullPage: {
        type: 'boolean',
        $$t: 'Enables full page screenshots',
        convert: true,
        default: false,
      },
    },
    // POST too: a map of a large group of single observations carries thousands of ids in its url.
    rest: ['GET /', 'POST /'],
    timeout: 0,
  })
  async get(
    ctx: Context<
      {
        url: string;
        height: number;
        width: number;
        fullPage: boolean;
        type: string;
        quality: number;
        waitFor?: string | number;
        encoding: string;
      },
      {
        $responseType: string;
        $statusCode: number;
        $statusMessage: string;
      }
    >,
  ) {
    const host = process.env.CHROME_API_ENDPOINT || 'http://localhost:9321';
    const screenshotUrl = `${host}/screenshot`;

    const { url, height, width, fullPage, type, quality, encoding, waitFor } = ctx.params;

    const options: any = {
      type,
      fullPage,
      encoding,
    };

    if (type === 'jpeg') {
      options.quality = quality;
    }

    return fetch(screenshotUrl, {
      method: 'POST',
      body: JSON.stringify({
        url,
        viewport: {
          height,
          width,
        },
        options,
        gotoOptions: {
          waitUntil: 'networkidle0',
          timeout: 600000,
        },
        waitFor,
      }),
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
      },
    })
      .then((response) => {
        ctx.meta.$responseType = response.headers.get('Content-Type');
        ctx.meta.$statusCode = response.status;
        ctx.meta.$statusMessage = response.statusText;

        return response;
      })
      .then((response) => response?.body?.getReader?.())
      .then((stream) => toReadableStream(stream));
  }

  @Action({
    params: {
      url: { type: 'url' },
      items: { type: 'array', min: 1, max: 50, items: 'object' },
      width: { type: 'number', convert: true, optional: true, default: 1280, max: 4000 },
      height: { type: 'number', convert: true, optional: true, default: 720, max: 4000 },
      quality: { type: 'number', convert: true, optional: true, default: 75, min: 0, max: 100 },
      readyTimeout: {
        type: 'number',
        convert: true,
        optional: true,
        default: 120000,
        min: 1000,
        max: 300000,
      },
    },
    rest: ['POST /batch'],
    timeout: 0,
  })
  async batch(
    ctx: Context<{
      url: string;
      items: object[];
      width: number;
      height: number;
      quality: number;
      readyTimeout: number;
    }>,
  ): Promise<{ images: string[] }> {
    const host = process.env.CHROME_API_ENDPOINT || 'http://localhost:9321';
    const response = await postJson(
      `${host}/function`,
      { code: BATCH_FUNCTION, context: ctx.params },
      BATCH_DEADLINE_MS,
    );
    const text = await readText(response, BATCH_MAX_RESPONSE_BYTES);
    const status = response.statusCode || 0;

    if (status < 200 || status > 299) {
      // Not the body: browserless quotes the failed url, and the batch url carries an auth token.
      throw new Errors.MoleculerError(
        `Screenshot batch failed with ${status}`,
        502,
        'SCREENSHOT_BATCH_FAILED',
      );
    }

    return JSON.parse(text);
  }
}
