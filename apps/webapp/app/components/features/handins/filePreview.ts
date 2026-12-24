/**
 * What the file viewer of a file upload assignment can show, and how it reads
 * it. Pure: no React, no DOM beyond `TextDecoder`, so the rules are tested on
 * their own (`__tests__/filePreview.test.ts`).
 *
 * A submitted file is never run or rendered as a document of this origin: code
 * and text are shown as text (HTML and SVG included, as their source), a zip
 * is listed and its entries read one at a time under a size cap, a notebook is
 * shown from its JSON (no HTML output), and only a PDF or a raster image is
 * handed to the browser's own viewer.
 */

/** The most bytes of a file shown as text. */
export const PREVIEW_TEXT_MAX_BYTES = 1024 * 1024;
/** The most bytes of a text coloured by syntax; a longer one is shown plain. */
export const PREVIEW_HIGHLIGHT_MAX_BYTES = 200 * 1024;
/** The most bytes of an image shown. */
export const PREVIEW_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/** The most bytes of a notebook read. */
export const PREVIEW_NOTEBOOK_MAX_BYTES = 10 * 1024 * 1024;
/** The most bytes of a PDF or a zip fetched to be shown (the upload cap). */
export const PREVIEW_DOCUMENT_MAX_BYTES = 50 * 1024 * 1024;
/** The most entries of a zip listed. */
/** The most pages of a PDF drawn in the page; the rest are in the download. */
export const PREVIEW_PDF_MAX_PAGES = 100;
export const PREVIEW_ZIP_MAX_ENTRIES = 2000;
/** A zip listing more entries than this is not opened in the page at all. */
export const PREVIEW_ZIP_MAX_LISTED = 20_000;

/**
 * How many entries a zip says it holds, read from its end-of-central-directory
 * record without parsing the directory; null when the record is not found or
 * the count is the zip64 marker (too many to say). Checked before the zip is
 * handed to the unpacker, which would read every entry's header first.
 */
export const zipEntryCount = (bytes: Uint8Array): number | null => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The record is 22 bytes plus a comment of at most 65,535.
  const first = Math.max(0, bytes.byteLength - 22 - 0xffff);
  for (let at = bytes.byteLength - 22; at >= first; at -= 1) {
    if (view.getUint32(at, true) !== 0x06054b50) continue;
    const count = view.getUint16(at + 10, true);
    return count === 0xffff ? null : count;
  }
  return null;
};

export type PreviewKind = 'text' | 'image' | 'pdf' | 'zip' | 'notebook' | 'none';

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

/** Extensions that are never text: shown as "no preview" without being read. */
const BINARY = new Set(
  (
    'doc docx ppt pptx xls xlsx odt ods odp pages numbers key rtf ' +
    'mp3 wav ogg m4a flac aac mp4 mov avi mkv webm wmv ' +
    'tar gz tgz bz2 xz 7z rar jar war iso dmg ' +
    'exe dll so dylib bin o a class pyc wasm ' +
    'ttf otf woff woff2 eot ico icns psd ai sketch fig heic tiff tif ' +
    'sqlite db parquet pkl npy npz h5'
  ).split(' ')
);

/** The lower-cased extension of a file name (no dot), or '' when it has none. */
export const extensionOf = (name: string): string => {
  const base = name.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
};

/**
 * How a file is shown, from its name alone. Anything not known to be an
 * image, a PDF, a zip, a notebook or a binary format is tried as text
 * (`decodeText` then says whether it is).
 */
export const previewKind = (name: string): PreviewKind => {
  const ext = extensionOf(name);
  if (ext in IMAGE_TYPES) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'zip') return 'zip';
  if (ext === 'ipynb') return 'notebook';
  if (BINARY.has(ext)) return 'none';
  return 'text';
};

/** The type an image is shown as: from its extension, never from the upload. */
export const imageTypeFor = (name: string): string | null => IMAGE_TYPES[extensionOf(name)] ?? null;

const LANGUAGES: Record<string, string> = {
  py: 'python',
  pyw: 'python',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  java: 'java',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  go: 'go',
  rs: 'rust',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  kt: 'kotlin',
  kts: 'kotlin',
  r: 'r',
  lua: 'lua',
  pl: 'perl',
  m: 'objectivec',
  sql: 'sql',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  vue: 'xml',
  css: 'css',
  scss: 'scss',
  less: 'less',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  cfg: 'ini',
  md: 'markdown',
  markdown: 'markdown',
  diff: 'diff',
  patch: 'diff',
  graphql: 'graphql',
};

const LANGUAGES_BY_NAME: Record<string, string> = {
  makefile: 'makefile',
  dockerfile: 'bash',
};

/** The highlight.js language a file is coloured as, or null for plain text. */
export const languageFor = (name: string): string | null => {
  const base = (name.split(/[\\/]/).pop() ?? '').toLowerCase();
  return LANGUAGES[extensionOf(name)] ?? LANGUAGES_BY_NAME[base] ?? null;
};

/**
 * The bytes as text, or null when they are not text: a NUL byte, or bytes
 * that are not UTF-8 (a UTF-16 file has NULs, so it is not shown either).
 */
export const decodeText = (bytes: Uint8Array): string | null => {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

/** Terminal colour codes, as notebooks keep them in error tracebacks. */
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
export const stripAnsi = (text: string): string => text.replace(ANSI, '');

// ─── Zip ───────────────────────────────────────────────────────────────────

export interface ZipRow {
  /** The entry's full path in the zip (a file), or the folder's path. */
  path: string;
  /** The last segment, as shown. */
  name: string;
  depth: number;
  folder: boolean;
}

/** Entries no student wrote: the archive tool's own. */
const isClutter = (path: string): boolean =>
  path.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(path) || /(^|\/)Thumbs\.db$/.test(path);

/**
 * The rows of a zip's listing: every file in path order, each folder once
 * before its first file, at most `PREVIEW_ZIP_MAX_ENTRIES` files. A path is
 * only ever shown: nothing is written anywhere, so `..` in one changes
 * nothing but how it reads.
 */
export const zipRows = (filePaths: readonly string[]): { rows: ZipRow[]; hidden: number } => {
  const files = filePaths
    .filter(path => path !== '' && !path.endsWith('/') && !isClutter(path))
    .sort((a, b) => a.localeCompare(b));
  const shown = files.slice(0, PREVIEW_ZIP_MAX_ENTRIES);
  const rows: ZipRow[] = [];
  const seen = new Set<string>();
  for (const path of shown) {
    const parts = path.split('/').filter(Boolean);
    for (let depth = 0; depth < parts.length - 1; depth += 1) {
      const folder = parts.slice(0, depth + 1).join('/');
      if (seen.has(folder)) continue;
      seen.add(folder);
      rows.push({ path: folder, name: parts[depth]!, depth, folder: true });
    }
    rows.push({
      path,
      name: parts[parts.length - 1] ?? path,
      depth: parts.length - 1,
      folder: false,
    });
  }
  return { rows, hidden: files.length - shown.length };
};

/** The part of JSZip's entry stream this file reads. */
export interface EntryStream {
  on(event: 'data', listener: (chunk: Uint8Array) => void): EntryStream;
  on(event: 'end', listener: () => void): EntryStream;
  on(event: 'error', listener: (error: Error) => void): EntryStream;
  resume(): EntryStream;
  pause(): EntryStream;
}

/**
 * One zip entry's bytes, unpacked as a stream and stopped at `maxBytes`: an
 * entry that unpacks to more answers `too_large`, whatever size its header
 * claims. Nothing past the cap is kept, and the unpacking is paused: JSZip
 * finishes the block of packed bytes it is on, and unpacks no more.
 */
export const readEntry = (
  open: () => EntryStream,
  maxBytes: number
): Promise<Uint8Array | 'too_large'> =>
  new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let done = false;
    const stream = open();
    stream
      .on('data', chunk => {
        if (done) return;
        total += chunk.byteLength;
        if (total > maxBytes) {
          done = true;
          stream.pause();
          resolve('too_large');
          return;
        }
        chunks.push(chunk);
      })
      .on('end', () => {
        if (done) return;
        done = true;
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        resolve(bytes);
      })
      .on('error', error => {
        if (done) return;
        done = true;
        reject(error);
      })
      .resume();
  });

// ─── Notebook ──────────────────────────────────────────────────────────────

export type NotebookOutput =
  | { kind: 'text'; text: string; error?: boolean }
  | { kind: 'image'; type: 'image/png' | 'image/jpeg'; base64: string };

export interface NotebookCell {
  type: 'code' | 'markdown' | 'raw';
  source: string;
  executionCount: number | null;
  outputs: NotebookOutput[];
}

export interface Notebook {
  /** The highlight.js language of its code cells, or null. */
  language: string | null;
  cells: NotebookCell[];
}

const joined = (value: unknown): string =>
  Array.isArray(value)
    ? value.filter(v => typeof v === 'string').join('')
    : typeof value === 'string'
      ? value
      : '';

const BASE64 = /^[A-Za-z0-9+/=\s]+$/;

const outputsOf = (raw: unknown): NotebookOutput[] => {
  if (!Array.isArray(raw)) return [];
  const outputs: NotebookOutput[] = [];
  for (const item of raw) {
    const output = item as Record<string, unknown> | null;
    if (!output || typeof output !== 'object') continue;
    if (output.output_type === 'stream') {
      const text = joined(output.text);
      if (text) outputs.push({ kind: 'text', text, error: output.name === 'stderr' });
    } else if (output.output_type === 'error') {
      const text = stripAnsi(
        Array.isArray(output.traceback)
          ? output.traceback.filter(v => typeof v === 'string').join('\n')
          : `${joined(output.ename)}: ${joined(output.evalue)}`
      );
      if (text) outputs.push({ kind: 'text', text, error: true });
    } else if (output.output_type === 'execute_result' || output.output_type === 'display_data') {
      const data = (output.data ?? {}) as Record<string, unknown>;
      // A picture the notebook saved, else its plain text. Its HTML is never used.
      const image = (['image/png', 'image/jpeg'] as const).find(type => joined(data[type]));
      const base64 = image ? joined(data[image]) : '';
      if (image && BASE64.test(base64)) {
        outputs.push({ kind: 'image', type: image, base64: base64.replace(/\s+/g, '') });
      } else {
        const text = joined(data['text/plain']);
        if (text) outputs.push({ kind: 'text', text });
      }
    }
  }
  return outputs;
};

/** A Jupyter notebook's cells from its JSON text, or null when it is not one. */
export const parseNotebook = (json: string): Notebook | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  const notebook = raw as Record<string, unknown> | null;
  if (!notebook || typeof notebook !== 'object' || !Array.isArray(notebook.cells)) return null;
  const metadata = (notebook.metadata ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const named = metadata.language_info?.name ?? metadata.kernelspec?.language;
  const language = typeof named === 'string' ? named.toLowerCase() : 'python';
  const cells: NotebookCell[] = [];
  for (const item of notebook.cells) {
    const cell = item as Record<string, unknown> | null;
    if (!cell || typeof cell !== 'object') continue;
    const type =
      cell.cell_type === 'code' ? 'code' : cell.cell_type === 'markdown' ? 'markdown' : 'raw';
    cells.push({
      type,
      source: joined(cell.source),
      executionCount: typeof cell.execution_count === 'number' ? cell.execution_count : null,
      outputs: type === 'code' ? outputsOf(cell.outputs) : [],
    });
  }
  return { language: /^[a-z0-9+#-]+$/.test(language) ? language : null, cells };
};
