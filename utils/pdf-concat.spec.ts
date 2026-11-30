import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { PdfConcatenator } from './pdf-concat';

const dir = mkdtempSync(join(tmpdir(), 'pdf-concat-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let fileCount = 0;
const writePdf = async (
  sizes: number[],
  shape: (doc: PDFDocument) => void = () => undefined,
  useObjectStreams = false,
) => {
  const doc = await PDFDocument.create();
  for (const size of sizes) doc.addPage([size, size]);
  shape(doc);
  const path = join(dir, `in-${(fileCount += 1)}.pdf`);
  writeFileSync(path, await doc.save({ useObjectStreams }));
  return path;
};

const concat = async (paths: string[]) => {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (chunk: Buffer) => chunks.push(chunk));
  const concatenator = new PdfConcatenator(out);
  for (const path of paths) await concatenator.append(path);
  await concatenator.finish();
  out.end();
  return Buffer.concat(chunks);
};

const pageSizes = async (pdf: Buffer) =>
  (await PDFDocument.load(pdf)).getPages().map((page) => page.getWidth());

describe('PdfConcatenator', () => {
  it('joins the pages of every part, in order', async () => {
    const pdf = await concat([await writePdf([100, 101]), await writePdf([102])]);

    expect(await pageSizes(pdf)).toEqual([100, 101, 102]);
  });

  it('counts the pages it has written', async () => {
    const concatenator = new PdfConcatenator(new PassThrough().resume());
    await concatenator.append(await writePdf([100, 101]));
    await concatenator.append(await writePdf([102]));

    expect(concatenator.pageCount).toBe(3);
  });

  it('ends with an xref stream, whose 8-byte offsets reach past the 10 digits of an xref table', async () => {
    const pdf = (await concat([await writePdf([100])])).toString('latin1');

    expect(pdf).toMatch(/\/Type \/XRef/);
    expect(pdf).toMatch(/\/W \[1 8 2\]/);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
  });

  it('keeps a string that only looks like a reference', async () => {
    const withNote = (doc: PDFDocument) => {
      doc.catalog.set(PDFName.of('Note'), PDFString.of('see 3 0 R'));
      doc.getPage(0).node.set(PDFName.of('Note'), PDFString.of('page (3 0 R) note'));
    };
    const pdf = await concat([await writePdf([100]), await writePdf([101], withNote)]);

    expect(pdf.toString('latin1')).toContain('(page (3 0 R) note)');
    expect(await pageSizes(pdf)).toEqual([100, 101]);
  });

  it('keeps a page size the part sets on its page tree instead of the page', async () => {
    const inherited = (doc: PDFDocument) => {
      const page = doc.getPage(0).node;
      const mediaBox = page.get(PDFName.of('MediaBox'));
      page.delete(PDFName.of('MediaBox'));
      doc.catalog.Pages().set(PDFName.of('MediaBox'), mediaBox);
    };
    const pdf = await concat([await writePdf([100]), await writePdf([150], inherited)]);

    expect(await pageSizes(pdf)).toEqual([100, 150]);
  });

  it('refuses a part written with object streams, which it cannot copy object by object', async () => {
    const concatenator = new PdfConcatenator(new PassThrough().resume());

    await expect(concatenator.append(await writePdf([100], undefined, true))).rejects.toThrow(
      'xref table',
    );
  });

  it('writes a PDF another reader opens', async () => {
    const parts = [await writePdf([100, 101, 102]), await writePdf([103]), await writePdf([104])];
    const pdf = await concat(parts);
    writeFileSync(join(dir, 'out.pdf'), pdf);

    const reopened = await PDFDocument.load(readFileSync(join(dir, 'out.pdf')));
    expect(reopened.getPageCount()).toBe(5);
  });
});
