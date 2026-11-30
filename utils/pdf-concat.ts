import { open } from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import type { Writable } from 'stream';

const ROOT_PAGES = 1;
const CATALOG = 2;
const FIRST_FREE = 3;
const TAIL_BYTES = 1024;
const WHITESPACE = ' \t\n\r\f\0';
const DELIMITERS = '()<>[]{}/%';

interface Reference {
  start: number;
  end: number;
  value: number;
}

interface PartXref {
  size: number;
  root: number;
  xrefOffset: number;
  objects: Array<{ num: number; offset: number }>;
}

async function readRange(file: FileHandle, start: number, end: number) {
  const buffer = Buffer.alloc(end - start);
  let read = 0;
  while (read < buffer.length) {
    const { bytesRead } = await file.read(buffer, read, buffer.length - read, start + read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}

async function readXref(file: FileHandle, fileSize: number): Promise<PartXref> {
  const tailStart = Math.max(0, fileSize - TAIL_BYTES);
  const tail = (await readRange(file, tailStart, fileSize)).toString('latin1');
  const startxref = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  if (!startxref) throw new Error('a PDF part has no startxref');

  const xrefOffset = Number(startxref[1]);
  const table = (await readRange(file, xrefOffset, fileSize)).toString('latin1');
  const trailerAt = table.indexOf('trailer');
  if (!table.startsWith('xref') || trailerAt < 0) {
    throw new Error('a PDF part must end in an xref table, not an xref stream');
  }

  const tokens = table.slice(4, trailerAt).trim().split(/\s+/);
  const objects: PartXref['objects'] = [];
  for (let i = 0; i < tokens.length; ) {
    const first = Number(tokens[i]);
    const count = Number(tokens[i + 1]);
    i += 2;
    for (let n = 0; n < count; n += 1, i += 3) {
      if (tokens[i + 2] === 'n') objects.push({ num: first + n, offset: Number(tokens[i]) });
    }
  }

  const trailer = table.slice(trailerAt);
  const root = /\/Root\s+(\d+)\s+0\s+R/.exec(trailer);
  const size = /\/Size\s+(\d+)/.exec(trailer);
  if (!root || !size) throw new Error('a PDF part has no /Root or /Size');

  objects.sort((a, b) => a.offset - b.offset);
  return { size: Number(size[1]), root: Number(root[1]), xrefOffset, objects };
}

function skipRegular(text: string, i: number) {
  while (i < text.length && !WHITESPACE.includes(text[i]) && !DELIMITERS.includes(text[i])) i += 1;
  return i;
}

function skipLiteralString(text: string, i: number) {
  for (let depth = 0; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && (depth -= 1) === 0) return i + 1;
  }
  throw new Error('a PDF part has an unterminated string');
}

function skipAngle(text: string, i: number) {
  if (text[i + 1] === text[i]) return i + 2;
  if (text[i] === '>') return i + 1;
  const end = text.indexOf('>', i);
  if (end < 0) throw new Error('a PDF part has an unterminated hex string');
  return end + 1;
}

function skipToken(text: string, i: number) {
  const c = text[i];
  if (c === '%') {
    const eol = text.slice(i).search(/[\r\n]/);
    return eol < 0 ? text.length : i + eol;
  }
  if (c === '(') return skipLiteralString(text, i);
  if (c === '<' || c === '>') return skipAngle(text, i);
  if (c === '/') return skipRegular(text, i + 1);
  return i + 1;
}

// Finds `n g R` outside strings; the head ends where `stream` starts, as stream data is binary.
function scanHead(text: string, from: number) {
  const refs: Reference[] = [];
  let ints: Array<{ start: number; end: number }> = [];
  let i = from;
  while (i < text.length) {
    if (WHITESPACE.includes(text[i])) {
      i += 1;
      continue;
    }
    if (DELIMITERS.includes(text[i])) {
      i = skipToken(text, i);
      ints = [];
      continue;
    }
    const end = skipRegular(text, i);
    const token = text.slice(i, end);
    if (token === 'stream' || token === 'endobj') return { refs, headEnd: i };
    if (/^\d+$/.test(token)) {
      ints = [...ints.slice(-1), { start: i, end }];
    } else {
      if (token === 'R' && ints.length === 2) {
        refs.push({ ...ints[0], value: Number(text.slice(ints[0].start, ints[0].end)) });
      }
      ints = [];
    }
    i = end;
  }
  return { refs, headEnd: text.length };
}

function renumber(head: string, refs: Reference[], base: number, from: number) {
  let result = '';
  let at = from;
  for (const ref of refs) {
    result += head.slice(at, ref.start) + String(ref.value + base);
    at = ref.end;
  }
  return result + head.slice(at);
}

// Joins PDFs one object at a time, so memory stays at one object whatever the size of the whole.
export class PdfConcatenator {
  pageCount = 0;
  private position = 0;
  private nextNum = FIRST_FREE;
  private readonly offsets: number[] = [];
  private readonly kids: number[] = [];
  private lang?: string;

  constructor(private readonly out: Writable) {}

  async append(path: string) {
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      const xref = await readXref(file, size);
      const base = this.nextNum - 1;
      const range = (index: number): [number, number] => {
        const next = xref.objects[index + 1];
        return [xref.objects[index].offset, next ? next.offset : xref.xrefOffset];
      };

      const catalogIndex = xref.objects.findIndex(({ num }) => num === xref.root);
      const catalog = (await readRange(file, ...range(catalogIndex))).toString('latin1');
      const pages = /\/Pages\s+(\d+)\s+0\s+R/.exec(catalog);
      if (!pages) throw new Error('a PDF part has no page tree');
      this.lang ??= /\/Lang\s*(\([^)]*\)|<[^>]*>)/.exec(catalog)?.[1];

      if (this.position === 0) await this.write(Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1'));
      for (let index = 0; index < xref.objects.length; index += 1) {
        const { num } = xref.objects[index];
        if (num === xref.root) continue;
        const bytes = await readRange(file, ...range(index));
        await this.copyObject(bytes, base, num === Number(pages[1]));
      }
      this.kids.push(Number(pages[1]) + base);
      this.nextNum = base + xref.size;
    } finally {
      await file.close();
    }
  }

  async finish() {
    if (this.position === 0) throw new Error('no PDF part was appended');
    const kids = this.kids.map((num) => `${num} 0 R`).join(' ');
    await this.writeObject(
      ROOT_PAGES,
      `<< /Type /Pages /Kids [${kids}] /Count ${this.pageCount} >>`,
    );
    const lang = this.lang ? ` /Lang ${this.lang}` : '';
    await this.writeObject(CATALOG, `<< /Type /Catalog /Pages ${ROOT_PAGES} 0 R${lang} >>`);

    const xrefNum = this.nextNum;
    const xrefOffset = this.position;
    this.offsets[xrefNum] = xrefOffset;
    const table = Buffer.alloc((xrefNum + 1) * 11);
    for (let num = 0; num <= xrefNum; num += 1) {
      const offset = this.offsets[num];
      if (offset === undefined) {
        table.writeUInt16BE(num === 0 ? 0xffff : 0, num * 11 + 9);
      } else {
        table.writeUInt8(1, num * 11);
        table.writeBigUInt64BE(BigInt(offset), num * 11 + 1);
      }
    }
    await this.write(
      Buffer.from(
        `${xrefNum} 0 obj\n<< /Type /XRef /Size ${xrefNum + 1} /W [1 8 2] /Root ${CATALOG} 0 R /Length ${table.length} >>\nstream\n`,
        'latin1',
      ),
    );
    await this.write(table);
    await this.write(Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`, 'latin1'));
  }

  private async copyObject(bytes: Buffer, base: number, isPartRoot: boolean) {
    const text = bytes.toString('latin1');
    const header = /^(\s*)(\d+)\s+(\d+)\s+obj/.exec(text);
    if (!header || header[3] !== '0') throw new Error('a PDF part object is not `n 0 obj`');
    const num = Number(header[2]) + base;

    const { refs, headEnd } = scanHead(text, header[0].length);
    let head = `${num} 0 obj` + renumber(text.slice(0, headEnd), refs, base, header[0].length);
    if (isPartRoot) {
      const count = /\/Count\s+(\d+)/.exec(head);
      if (!count) throw new Error('a PDF part page tree has no /Count');
      this.pageCount += Number(count[1]);
      head = head.replace('<<', `<< /Parent ${ROOT_PAGES} 0 R`);
    }

    this.offsets[num] = this.position;
    await this.write(Buffer.concat([Buffer.from(head, 'latin1'), bytes.subarray(headEnd)]));
  }

  private async writeObject(num: number, body: string) {
    this.offsets[num] = this.position;
    await this.write(Buffer.from(`${num} 0 obj\n${body}\nendobj\n`, 'latin1'));
  }

  private async write(chunk: Buffer) {
    if (this.out.destroyed) throw new Error('the PDF output was closed');
    this.position += chunk.length;
    if (this.out.write(chunk)) return;
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => {
        this.out.off('drain', done).off('close', closed).off('error', done);
        if (error) reject(error);
        else resolve();
      };
      const closed = () => done(new Error('the PDF output was closed'));
      this.out.on('drain', done).on('close', closed).on('error', done);
    });
  }
}
