/**
 * The submitted-file viewer's rules (`filePreview.ts`):
 *
 *   - what each file name is shown as, and that HTML and SVG are text, never
 *     an image or a document;
 *   - bytes that are not text are not shown as text;
 *   - a zip's listing: path order, folders once, the archive tool's own
 *     entries left out, a cap on the files listed;
 *   - a zip entry is unpacked only up to the cap asked for, whatever it would
 *     unpack to (a real zip, read through JSZip);
 *   - a notebook's cells and saved outputs, never its HTML output, and only a
 *     base64 picture as a picture.
 */

import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';

import {
  PREVIEW_ZIP_MAX_ENTRIES,
  decodeText,
  imageTypeFor,
  languageFor,
  parseNotebook,
  previewKind,
  readEntry,
  stripAnsi,
  zipRows,
  zipEntryCount,
  type EntryStream,
} from '../filePreview';

describe('what a file is shown as', () => {
  it.each([
    ['main.py', 'text'],
    ['src/App.tsx', 'text'],
    ['Makefile', 'text'],
    ['.gitignore', 'text'],
    ['notes', 'text'],
    ['data.csv', 'text'],
    // Markup is shown as its source: never rendered, never an image.
    ['index.html', 'text'],
    ['logo.svg', 'text'],
    ['photo.PNG', 'image'],
    ['scan.jpeg', 'image'],
    ['report.pdf', 'pdf'],
    ['project.zip', 'zip'],
    ['lab.ipynb', 'notebook'],
    ['essay.docx', 'none'],
    ['slides.pptx', 'none'],
    ['demo.mp4', 'none'],
    ['a.tar.gz', 'none'],
    ['app.exe', 'none'],
  ])('%s is %s', (name, kind) => {
    expect(previewKind(name)).toBe(kind);
  });

  it('types an image from its extension only', () => {
    expect(imageTypeFor('a.jpg')).toBe('image/jpeg');
    expect(imageTypeFor('a.svg')).toBeNull();
    expect(imageTypeFor('a.html')).toBeNull();
  });

  it('names a language for common code, and none for the rest', () => {
    expect(languageFor('a/b/main.py')).toBe('python');
    expect(languageFor('App.TSX')).toBe('typescript');
    expect(languageFor('index.html')).toBe('xml');
    expect(languageFor('Makefile')).toBe('makefile');
    expect(languageFor('notes.txt')).toBeNull();
    expect(languageFor('README')).toBeNull();
  });
});

describe('text', () => {
  it('decodes UTF-8 and refuses anything else', () => {
    expect(decodeText(new TextEncoder().encode('héllo\n'))).toBe('héllo\n');
    expect(decodeText(new Uint8Array([0x68, 0x00, 0x69]))).toBeNull();
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x41]))).toBeNull();
    expect(decodeText(new Uint8Array())).toBe('');
  });

  it('strips terminal colour codes', () => {
    expect(stripAnsi('\u001b[0;31mNameError\u001b[0m: x')).toBe('NameError: x');
  });
});

describe("a zip's listing", () => {
  it('reads the entry count from the end record, and gives none for zip64 or no record', () => {
    const record = (count: number, comment = 0) => {
      const bytes = new Uint8Array(30 + 22 + comment);
      const view = new DataView(bytes.buffer);
      view.setUint32(30, 0x06054b50, true);
      view.setUint16(30 + 10, count, true);
      view.setUint16(30 + 20, comment, true);
      return bytes;
    };
    expect(zipEntryCount(record(3))).toBe(3);
    expect(zipEntryCount(record(41_000, 12))).toBe(41_000);
    expect(zipEntryCount(record(0xffff))).toBeNull();
    expect(zipEntryCount(new Uint8Array(100))).toBeNull();
    expect(zipEntryCount(new Uint8Array(5))).toBeNull();
  });

  it('lists files in path order, each folder once, without the archive tool’s entries', () => {
    const { rows, hidden } = zipRows([
      'proj/src/b.py',
      'proj/',
      'proj/src/a.py',
      'proj/README.md',
      '__MACOSX/proj/._a.py',
      'proj/.DS_Store',
      'top.txt',
    ]);
    expect(hidden).toBe(0);
    expect(
      rows.map(r => `${'  '.repeat(r.depth)}${r.folder ? '[' + r.name + ']' : r.name}`)
    ).toEqual(['[proj]', '  README.md', '  [src]', '    a.py', '    b.py', 'top.txt']);
    expect(rows.find(r => r.name === 'a.py')!.path).toBe('proj/src/a.py');
  });

  it('lists at most the cap, and says how many it left out', () => {
    const paths = Array.from({ length: PREVIEW_ZIP_MAX_ENTRIES + 7 }, (_, i) => `f${i}.txt`);
    const { rows, hidden } = zipRows(paths);
    expect(rows).toHaveLength(PREVIEW_ZIP_MAX_ENTRIES);
    expect(hidden).toBe(7);
  });
});

describe('reading a zip entry', () => {
  const zipOf = async (files: Record<string, Uint8Array | string>) => {
    const zip = new JSZip();
    for (const [name, data] of Object.entries(files)) zip.file(name, data);
    const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    return { bytes, zip: await JSZip.loadAsync(bytes) };
  };
  const stream = (zip: JSZip, path: string) => () =>
    (
      zip.file(path) as unknown as { internalStream(type: 'uint8array'): EntryStream }
    ).internalStream('uint8array');

  it('reads an entry under the cap', async () => {
    const { zip } = await zipOf({ 'a.py': 'print("hi")\n' });
    const bytes = await readEntry(stream(zip, 'a.py'), 1024);
    expect(decodeText(bytes as Uint8Array)).toBe('print("hi")\n');
  });

  it('stops at the cap for an entry that unpacks to far more than it weighs', async () => {
    // 64 MB of zeros: well under a megabyte in the zip.
    const size = 64 * 1024 * 1024;
    const { bytes: packed, zip } = await zipOf({ 'bomb.txt': new Uint8Array(size) });
    expect(packed.byteLength).toBeLessThan(1024 * 1024);
    let seen = 0;
    const counting = () => {
      const inner = stream(zip, 'bomb.txt')();
      inner.on('data', chunk => {
        seen += chunk.byteLength;
      });
      return inner;
    };
    expect(await readEntry(counting, 64 * 1024)).toBe('too_large');
    // Paused once over the cap. The block being unpacked at that moment is
    // finished (JSZip pauses between blocks of the packed bytes), the rest of
    // the entry never is.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(seen).toBeLessThan(size / 2);
  });
});

describe('a notebook', () => {
  const notebook = (cells: unknown[], metadata: unknown = {}) =>
    JSON.stringify({ cells, metadata, nbformat: 4 });

  it('reads cells, saved text and pictures, and never the HTML output', () => {
    const parsed = parseNotebook(
      notebook(
        [
          { cell_type: 'markdown', source: ['# Title\n', '<script>alert(1)</script>'] },
          {
            cell_type: 'code',
            execution_count: 3,
            source: 'print(1)',
            outputs: [
              { output_type: 'stream', name: 'stdout', text: ['1\n'] },
              {
                output_type: 'execute_result',
                data: { 'text/html': '<img src=x onerror=alert(1)>', 'text/plain': 'frame' },
              },
              { output_type: 'display_data', data: { 'image/png': 'aGVsbG8=\n' } },
              { output_type: 'display_data', data: { 'image/png': '"><script>' } },
              {
                output_type: 'error',
                ename: 'NameError',
                evalue: 'x',
                traceback: ['\u001b[31mNameError\u001b[0m: x'],
              },
            ],
          },
        ],
        { language_info: { name: 'Python' } }
      )
    )!;
    expect(parsed.language).toBe('python');
    expect(parsed.cells[0]).toMatchObject({
      type: 'markdown',
      source: '# Title\n<script>alert(1)</script>',
      outputs: [],
    });
    expect(parsed.cells[1]).toMatchObject({ type: 'code', executionCount: 3, source: 'print(1)' });
    expect(parsed.cells[1]!.outputs).toEqual([
      { kind: 'text', text: '1\n', error: false },
      { kind: 'text', text: 'frame' },
      { kind: 'image', type: 'image/png', base64: 'aGVsbG8=' },
      { kind: 'text', text: 'NameError: x', error: true },
    ]);
    expect(JSON.stringify(parsed)).not.toContain('onerror');
  });

  it('is not a notebook without cells, or when it is not JSON', () => {
    expect(parseNotebook('{"cells": 3}')).toBeNull();
    expect(parseNotebook('not json')).toBeNull();
    expect(parseNotebook('null')).toBeNull();
  });

  it('names no language it cannot use as one', () => {
    expect(
      parseNotebook(notebook([], { language_info: { name: 'py thon"><' } }))!.language
    ).toBeNull();
    expect(parseNotebook(notebook([]))!.language).toBe('python');
  });
});
