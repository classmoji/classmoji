import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Modal } from 'antd';
import { IconDownload, IconFolder } from '@tabler/icons-react';

import {
  PREVIEW_DOCUMENT_MAX_BYTES,
  PREVIEW_HIGHLIGHT_MAX_BYTES,
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_NOTEBOOK_MAX_BYTES,
  PREVIEW_TEXT_MAX_BYTES,
  decodeText,
  imageTypeFor,
  languageFor,
  parseNotebook,
  previewKind,
  readEntry,
  zipRows,
  zipEntryCount,
  PREVIEW_ZIP_MAX_LISTED,
  type EntryStream,
  type Notebook,
  type ZipRow,
} from './filePreview';
import FileTypeIcon from './FileTypeIcon';
import { HANDIN_SESSION_ENDED } from '~/utils/handInRefusals';

const PdfPages = lazy(() => import('./PdfPages'));
import './handInViewer.css';

/**
 * The viewer of one file of a file upload assignment's submission, for its
 * student and the class's teaching team: code and text with line numbers and
 * syntax colours, a zip as a file tree whose entries open the same way, a PDF
 * and raster images in the browser's own viewer, a notebook's cells and saved
 * outputs. Anything else offers the download.
 *
 * Nothing submitted runs here. The bytes come from the download route
 * (`api.handin-file.$class.$fileId`: its gate, and its VIEW row for staff),
 * are read in this page as data, and are shown as text nodes, or as a blob the
 * viewer names the type of (`application/pdf`, a raster image type from the
 * extension). HTML and SVG are shown as their source. The rules are in
 * `filePreview.ts`.
 */

export interface ViewableFile {
  id: string;
  filename: string;
  sizeBytes: number;
}

/** Reads a file's bytes, or says it is over the cap it was asked to stay under. */
type Load = (maxBytes: number) => Promise<Uint8Array | 'too_large'>;

type Shown =
  | { state: 'loading' }
  | { state: 'none'; why: string }
  | { state: 'text'; text: string; html: string | null }
  | { state: 'blob'; kind: 'image'; url: string }
  | { state: 'pdf'; bytes: Uint8Array }
  | { state: 'notebook'; notebook: Notebook; html: (string | null)[] }
  | { state: 'zip'; rows: ZipRow[]; hidden: number; open: (path: string) => Load };

const TOO_LARGE = 'This file is too large to show here. Download it to open it.';
const NO_PREVIEW = 'There is no preview for this kind of file. Download it to open it.';

/** The text coloured by highlight.js (it escapes the text itself), or null for plain text. */
const highlight = async (text: string, language: string | null): Promise<string | null> => {
  if (!language || text.length > PREVIEW_HIGHLIGHT_MAX_BYTES) return null;
  try {
    const { default: hljs } = await import('highlight.js/lib/common');
    if (!hljs.getLanguage(language)) return null;
    return hljs.highlight(text, { language, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
};

const prepare = async (name: string, load: Load, nested: boolean): Promise<Shown> => {
  const kind = previewKind(name);
  if (kind === 'none') return { state: 'none', why: NO_PREVIEW };

  if (kind === 'image' || kind === 'pdf') {
    const bytes = await load(
      kind === 'image' ? PREVIEW_IMAGE_MAX_BYTES : PREVIEW_DOCUMENT_MAX_BYTES
    );
    if (bytes === 'too_large') return { state: 'none', why: TOO_LARGE };
    // A PDF is drawn page by page (`PdfPages`), never framed: nothing in it is live.
    if (kind === 'pdf') return { state: 'pdf', bytes };
    return {
      state: 'blob',
      kind,
      url: URL.createObjectURL(new Blob([bytes as BlobPart], { type: imageTypeFor(name)! })),
    };
  }

  if (kind === 'zip') {
    // A zip inside a zip is not opened: one level, so the unpacking is bounded.
    if (nested) return { state: 'none', why: 'Download the zip to open a zip inside it.' };
    const bytes = await load(PREVIEW_DOCUMENT_MAX_BYTES);
    if (bytes === 'too_large') return { state: 'none', why: TOO_LARGE };
    const listed = zipEntryCount(bytes as Uint8Array);
    if (listed === null || listed > PREVIEW_ZIP_MAX_LISTED) {
      return { state: 'none', why: 'This zip has too many files to show here. Download it.' };
    }
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(bytes);
    const { rows, hidden } = zipRows(Object.keys(zip.files).filter(path => !zip.files[path]!.dir));
    return {
      state: 'zip',
      rows,
      hidden,
      open: path => maxBytes =>
        readEntry(
          // `internalStream` is JSZip's documented stream of one entry; its
          // types leave it out.
          () =>
            (
              zip.file(path) as unknown as { internalStream(type: 'uint8array'): EntryStream }
            ).internalStream('uint8array'),
          maxBytes
        ),
    };
  }

  const bytes = await load(
    kind === 'notebook' ? PREVIEW_NOTEBOOK_MAX_BYTES : PREVIEW_TEXT_MAX_BYTES
  );
  if (bytes === 'too_large') return { state: 'none', why: TOO_LARGE };
  const text = decodeText(bytes);
  if (text == null) return { state: 'none', why: NO_PREVIEW };
  if (kind === 'notebook') {
    const notebook = parseNotebook(text);
    if (notebook) {
      const html = await Promise.all(
        notebook.cells.map(cell =>
          cell.type === 'code' ? highlight(cell.source, notebook.language) : Promise.resolve(null)
        )
      );
      return { state: 'notebook', notebook, html };
    }
  }
  if (text.length > PREVIEW_TEXT_MAX_BYTES) return { state: 'none', why: TOO_LARGE };
  return { state: 'text', text, html: await highlight(text, languageFor(name)) };
};

/** Text with a line-number gutter; `html` is highlight.js's escaped markup of the same text. */
const Code = ({ text, html }: { text: string; html: string | null }) => {
  const lines = useMemo(() => {
    const count = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    return Array.from({ length: Math.max(1, count) }, (_, i) => i + 1).join('\n');
  }, [text]);
  return (
    <div className="handin-code flex min-w-0 text-[13px] leading-5">
      <pre aria-hidden className="m-0 select-none py-3 pl-3 pr-3 text-right text-ink-4">
        {lines}
      </pre>
      {html != null ? (
        <pre className="m-0 min-w-0 flex-1 overflow-x-auto py-3 pr-4">
          <code dangerouslySetInnerHTML={{ __html: html }} />
        </pre>
      ) : (
        <pre className="m-0 min-w-0 flex-1 overflow-x-auto py-3 pr-4">
          <code>{text}</code>
        </pre>
      )}
    </div>
  );
};

const NotebookView = ({ notebook, html }: { notebook: Notebook; html: (string | null)[] }) => (
  <div className="flex flex-col gap-3 p-4">
    {notebook.cells.length === 0 && (
      <div className="text-sm text-ink-3">This notebook is empty.</div>
    )}
    {notebook.cells.map((cell, index) => (
      // Cells have no id of their own; a notebook shown is never reordered.
      <div key={index} className="flex flex-col gap-1.5">
        {cell.type === 'code' ? (
          <div className="rounded-lg ring-1 ring-line overflow-hidden">
            <div className="px-3 pt-2 text-xs text-ink-3">In [{cell.executionCount ?? ' '}]</div>
            <Code text={cell.source} html={html[index] ?? null} />
          </div>
        ) : (
          <div className="whitespace-pre-wrap break-words text-sm text-ink-1">{cell.source}</div>
        )}
        {cell.outputs.map((output, at) =>
          output.kind === 'image' ? (
            <img
              key={at}
              alt="Cell output"
              className="max-w-full self-start rounded bg-white"
              src={`data:${output.type};base64,${output.base64}`}
            />
          ) : (
            <pre
              key={at}
              className={`m-0 overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-page-over p-3 text-[13px] leading-5 ${
                output.error ? 'text-rose-ink' : 'text-ink-1'
              }`}
            >
              {output.text}
            </pre>
          )
        )}
      </div>
    ))}
  </div>
);

const ZipView = ({
  rows,
  hidden,
  open,
}: {
  rows: ZipRow[];
  hidden: number;
  open: (path: string) => Load;
}) => {
  const first = rows.find(row => !row.folder)?.path ?? null;
  const [selected, setSelected] = useState<string | null>(first);
  const load = useMemo(() => (selected ? open(selected) : null), [selected, open]);
  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <nav
        aria-label="Files in the zip"
        className="max-h-48 shrink-0 overflow-auto border-b border-line py-2 md:max-h-none md:w-64 md:border-b-0 md:border-r"
      >
        {rows.length === 0 && <div className="px-3 text-sm text-ink-3">This zip is empty.</div>}
        {rows.map(row =>
          row.folder ? (
            <div
              key={`d:${row.path}`}
              className="flex items-center gap-1.5 py-1 pr-3 text-sm text-ink-3"
              style={{ paddingLeft: 12 + row.depth * 14 }}
            >
              <IconFolder size={14} className="shrink-0" />
              <span className="truncate">{row.name}</span>
            </div>
          ) : (
            <button
              key={`f:${row.path}`}
              type="button"
              title={row.path}
              aria-current={row.path === selected}
              onClick={() => setSelected(row.path)}
              className={`flex w-full items-center gap-1.5 py-1 pr-3 text-left text-sm ${
                row.path === selected
                  ? 'bg-nav-hover font-medium text-ink-0'
                  : 'text-ink-1 hover:bg-nav-hover'
              }`}
              style={{ paddingLeft: 12 + row.depth * 14 }}
            >
              <FileTypeIcon name={row.name} size={14} />
              <span className="truncate">{row.name}</span>
            </button>
          )
        )}
        {hidden > 0 && (
          <div className="px-3 pt-2 text-xs text-ink-3">
            {hidden.toLocaleString('en-US')} more files are not listed. Download the zip to see
            them.
          </div>
        )}
      </nav>
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {selected && load ? (
          <Preview key={selected} name={selected} load={load} nested />
        ) : (
          <div className="p-6 text-sm text-ink-3">Choose a file to read it.</div>
        )}
      </div>
    </div>
  );
};

/** The download answered that nobody is signed in. */
class SessionEnded extends Error {}

/** One file shown: a submitted file, or an entry of a submitted zip (`nested`). */
const Preview = ({
  name,
  load,
  nested = false,
}: {
  name: string;
  load: Load;
  nested?: boolean;
}) => {
  const [shown, setShown] = useState<Shown>({ state: 'loading' });
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    setShown({ state: 'loading' });
    prepare(name, load, nested)
      .then(next => {
        if (next.state === 'blob') url = next.url;
        if (live) setShown(next);
        else if (url) URL.revokeObjectURL(url);
      })
      .catch((error: unknown) => {
        if (!live) return;
        const why =
          error instanceof SessionEnded
            ? HANDIN_SESSION_ENDED
            : 'This file could not be read. Download it to open it.';
        setShown({ state: 'none', why });
      });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [name, load, nested]);

  if (shown.state === 'loading') return <div className="p-6 text-sm text-ink-3">Loading…</div>;
  if (shown.state === 'none') return <div className="p-6 text-sm text-ink-3">{shown.why}</div>;
  if (shown.state === 'text') return <Code text={shown.text} html={shown.html} />;
  if (shown.state === 'notebook')
    return <NotebookView notebook={shown.notebook} html={shown.html} />;
  if (shown.state === 'zip') {
    return <ZipView rows={shown.rows} hidden={shown.hidden} open={shown.open} />;
  }
  if (shown.state === 'pdf') {
    return (
      <Suspense fallback={<div className="p-6 text-sm text-ink-3">Loading…</div>}>
        <PdfPages bytes={shown.bytes} name={name} />
      </Suspense>
    );
  }
  return (
    <div className="flex justify-center p-4">
      <img alt={name} src={shown.url} className="max-w-full" />
    </div>
  );
};

const hrefFor = (classSlug: string, fileId: string) =>
  `/api/handin-file/${encodeURIComponent(classSlug)}/${fileId}`;

/** Reads a submitted file from the download route, under the cap asked for. */
const useFileLoad = (classSlug: string, file: ViewableFile | null): Load | null => {
  // By id and size, not the object: a revalidated loader hands over a new
  // object for the same file, which must not fetch it again.
  const id = file?.id;
  const sizeBytes = file?.sizeBytes;
  return useMemo<Load | null>(() => {
    if (id === undefined || sizeBytes === undefined) return null;
    return async maxBytes => {
      // Its stored size decides before anything is fetched.
      if (sizeBytes > maxBytes) return 'too_large';
      const response = await fetch(hrefFor(classSlug, id));
      if (response.status === 401) throw new SessionEnded();
      if (!response.ok) throw new Error(`download failed: ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return bytes.byteLength > maxBytes ? 'too_large' : bytes;
    };
  }, [classSlug, id, sizeBytes]);
};

/** One submitted file shown in the page itself: fills the box it is put in. */
export const HandInFilePreview = ({
  classSlug,
  file,
}: {
  classSlug: string;
  file: ViewableFile;
}) => {
  const load = useFileLoad(classSlug, file);
  return load ? <Preview key={file.id} name={file.filename} load={load} /> : null;
};

const HandInFileViewer = ({
  classSlug,
  file,
  onClose,
}: {
  classSlug: string;
  /** The file to show; null closes the viewer. */
  file: ViewableFile | null;
  onClose: () => void;
}) => {
  const href = file ? hrefFor(classSlug, file.id) : '';
  const load = useFileLoad(classSlug, file);

  return (
    <Modal
      open={Boolean(file)}
      onCancel={onClose}
      footer={null}
      destroyOnHidden
      width="min(1100px, calc(100vw - 32px))"
      styles={{ body: { padding: 0 } }}
      title={
        file && (
          <div className="flex items-center gap-3 pr-8">
            <span className="min-w-0 truncate">{file.filename}</span>
            <a
              href={href}
              download
              className="inline-flex shrink-0 items-center gap-1 text-sm font-normal text-ink-2 hover:text-ink-1"
            >
              <IconDownload size={15} /> Download
            </a>
          </div>
        )
      }
    >
      <div className="h-[75vh] overflow-auto border-t border-line">
        {file && load && <Preview key={file.id} name={file.filename} load={load} />}
      </div>
    </Modal>
  );
};

export default HandInFileViewer;
