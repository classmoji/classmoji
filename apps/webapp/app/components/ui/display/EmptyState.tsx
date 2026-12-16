/**
 * The empty state of a list page (AGENTS.md's Standard Page Layout): centred
 * `py-12` text, a `font-medium` line over a `text-sm` line, no decorative
 * emoji. Theme tokens only, so it reads in light and dark alike.
 */
export function EmptyState({ title, line }: { title: string; line: string }) {
  return (
    <div className="py-12 text-center">
      <div className="font-medium text-ink-1">{title}</div>
      <div className="text-sm text-ink-3">{line}</div>
    </div>
  );
}

export default EmptyState;
