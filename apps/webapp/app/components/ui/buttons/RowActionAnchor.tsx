interface RowActionAnchorProps {
  href: string;
  icon: React.ReactNode;
  children: React.ReactNode;
  /** Target another app's own origin in a new tab — a Download or an Open
   * has to stay middle-clickable/copyable like any other link. Omit for a
   * same-tab navigation to another in-app route. */
  newTab?: boolean;
}

/**
 * A row action rendered as a real `<a>`, not `RowActionButton`'s
 * `<div role="button">` — for an action that must keep right-click/
 * middle-click/new-tab working (a download, a route on another app's
 * origin), which a div can't support. Styled to match `RowActionButton`'s
 * look; pass alongside `TableActionButtons`' children the same way.
 *
 * Every colour is `!important`, deliberately: an `<a>` is styled by
 * unlayered global/antd CSS, which beats Tailwind's `utilities` layer
 * whatever the source order, so a plain `hover:text-gray-800` next to an
 * `!text-gray-600` never applies. Keep the markers.
 */
const RowActionAnchor = ({ href, icon, children, newTab = false }: RowActionAnchorProps) => (
  <a
    href={href}
    {...(newTab ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
    className="flex items-center gap-1 !text-gray-600 hover:!text-gray-800 dark:!text-gray-300 dark:hover:!text-gray-100 no-underline cursor-pointer"
  >
    {icon}
    <span>{children}</span>
  </a>
);

export default RowActionAnchor;
