import { useEffect, useRef, useState } from 'react';
import { PREVIEW_PDF_MAX_PAGES } from './filePreview';

/**
 * A submitted PDF drawn page by page onto canvases (pdf.js, loaded on first
 * use). Pictures only: no link, form or script of the PDF is live, so a
 * submitted file cannot send its reader anywhere. Each page is drawn when it
 * nears the screen; at most `PREVIEW_PDF_MAX_PAGES` are shown.
 */
const PdfPages = ({ bytes, name }: { bytes: Uint8Array; name: string }) => {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<
    { is: 'loading' } | { is: 'failed' } | { is: 'ready'; pages: number; hidden: number }
  >({ is: 'loading' });

  useEffect(() => {
    let live = true;
    let observer: IntersectionObserver | null = null;
    let close: (() => void) | null = null;
    (async () => {
      const [pdfjs, worker] = await Promise.all([
        import('pdfjs-dist'),
        import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
      ]);
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      // pdf.js takes the buffer over: hand it a copy, the caller keeps its own.
      const task = pdfjs.getDocument({
        data: bytes.slice(),
        enableXfa: false,
      });
      close = () => void task.destroy();
      const doc = await task.promise;
      if (!live || !box.current) return;
      const pages = Math.min(doc.numPages, PREVIEW_PDF_MAX_PAGES);
      setState({ is: 'ready', pages, hidden: doc.numPages - pages });
      const first = await doc.getPage(1);
      if (!live || !box.current) return;
      const width = Math.min(box.current.clientWidth - 32, 1000);
      const base = first.getViewport({ scale: 1 });
      const scale = Math.max(0.2, width / base.width);
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const drawn = new Set<number>();
      const draw = async (canvas: HTMLCanvasElement, number: number) => {
        if (drawn.has(number)) return;
        drawn.add(number);
        const page = number === 1 ? first : await doc.getPage(number);
        if (!live) return;
        const viewport = page.getViewport({ scale: scale * ratio });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / ratio)}px`;
        canvas.style.height = `${Math.floor(viewport.height / ratio)}px`;
        // No annotation layer is ever made: links and forms are not drawn as controls.
        await page.render({ canvas, viewport }).promise.catch(() => {});
      };
      observer = new IntersectionObserver(
        entries => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const canvas = entry.target as HTMLCanvasElement;
            void draw(canvas, Number(canvas.dataset.page));
          }
        },
        { root: null, rootMargin: '600px 0px' }
      );
      // The canvases exist once the ready state has rendered.
      requestAnimationFrame(() => {
        if (!live || !box.current) return;
        for (const canvas of box.current.querySelectorAll('canvas')) {
          // A placeholder of the first page's shape until its own is drawn.
          canvas.style.width = `${Math.floor(base.width * scale)}px`;
          canvas.style.height = `${Math.floor(base.height * scale)}px`;
          observer?.observe(canvas);
        }
      });
    })().catch(() => {
      if (live) setState({ is: 'failed' });
    });
    return () => {
      live = false;
      observer?.disconnect();
      close?.();
    };
  }, [bytes]);

  if (state.is === 'failed') {
    return (
      <div className="p-6 text-sm text-ink-3">
        This PDF could not be shown here. Download it to open it.
      </div>
    );
  }
  return (
    <div ref={box} className="flex flex-col items-center gap-3 p-4" aria-label={name}>
      {state.is === 'loading' && <div className="p-2 text-sm text-ink-3">Loading…</div>}
      {state.is === 'ready' &&
        Array.from({ length: state.pages }, (_, index) => (
          <canvas
            key={index}
            data-page={index + 1}
            aria-label={`Page ${index + 1}`}
            className="max-w-full bg-white ring-1 ring-line"
          />
        ))}
      {state.is === 'ready' && state.hidden > 0 && (
        <div className="text-sm text-ink-3">
          {state.hidden} more {state.hidden === 1 ? 'page' : 'pages'}: download the file to read
          them.
        </div>
      )}
    </div>
  );
};

export default PdfPages;
