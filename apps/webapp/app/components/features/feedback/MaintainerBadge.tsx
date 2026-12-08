/** Marks a post or comment written by a Classmoji maintainer. Orchid — the
 * same "Pro"/"Maintainer" marker as ProPill and the admin "Pro" chip. */
export function MaintainerBadge() {
  return (
    <span
      className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold"
      style={{ background: 'var(--orchid-bg)', color: 'var(--orchid-ink)' }}
    >
      Maintainer
    </span>
  );
}
