/**
 * The loading placeholder shown over a page iframe before it reports
 * loaded — a big block (the page's cover/first image), a medium one (the
 * title), then a few thin lines (body text).
 */
interface PageFramePlaceholderProps {
  /** How many thin "text line" bars to draw under the title bar. */
  lines?: number;
}

const PageFramePlaceholder = ({ lines = 3 }: PageFramePlaceholderProps) => (
  <div
    className="absolute inset-0 z-10 animate-pulse space-y-3 bg-white p-6 dark:bg-neutral-900"
    aria-hidden="true"
  >
    <div className="h-28 w-full rounded-xl bg-gray-100 dark:bg-neutral-800" />
    <div className="h-6 w-2/3 rounded-md bg-gray-100 dark:bg-neutral-800" />
    {Array.from({ length: lines }, (_, i) => (
      <div
        key={i}
        className={`h-3 rounded bg-gray-100 dark:bg-neutral-800 ${
          i === 0 ? 'w-full' : i === 1 ? 'w-5/6' : 'w-4/6'
        }`}
      />
    ))}
  </div>
);

export default PageFramePlaceholder;
