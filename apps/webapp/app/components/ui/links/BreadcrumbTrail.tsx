import { Fragment } from 'react';
import { Link } from 'react-router';
import BackButton from '~/components/ui/buttons/BackButton';

export interface BreadcrumbCrumb {
  key: string;
  label: React.ReactNode;
  /** Omit for a non-interactive crumb — the terminal one (always plain
   * text, bold), or an inert intermediate one (e.g. a module name with no
   * page of its own to link to). */
  to?: string;
  /** Overrides the default `truncate max-w-[16rem]` (intermediate crumbs)
   * or `font-semibold text-ink-1 truncate max-w-[24rem]` (the last one). */
  className?: string;
}

interface BreadcrumbTrailProps {
  /** The leading "back to X" chevron. */
  backLabel: string;
  onBack: () => void;
  /** The crumb chain after Back. */
  items: BreadcrumbCrumb[];
  /** Rendered after the trail, inside the `<nav>` — e.g. a Published/Draft
   * Pill. */
  action?: React.ReactNode;
  className?: string;
}

/**
 * A page's "Back to X" + crumb trail, the pattern `admin.$class.pages_.
 * $pageId`, `admin.$class.students_.$login`, `admin.$class.assignments_.$id`,
 * `student.$class.pages_.$pageId` and `student.$class.assignments_.$id`
 * each hand-rolled independently, with real drift between them: `/` text
 * vs. a chevron icon vs. a literal `›` as the separator, ink tokens vs.
 * literal gray for the text. One look here: ink tokens throughout, `/` as
 * the separator (the admin pages' own convention, already consistent with
 * itself across three routes) — `BackButton`'s own default styling, not a
 * per-caller override.
 */
const BreadcrumbTrail = ({
  backLabel,
  onBack,
  items,
  action,
  className = '',
}: BreadcrumbTrailProps) => (
  <nav
    aria-label="Breadcrumb"
    className={`flex items-center gap-1.5 mt-2 mb-3 text-sm text-ink-2 flex-wrap ${className}`}
  >
    <BackButton onClick={onBack} label={backLabel} />
    {items.map((item, idx) => {
      const isLast = idx === items.length - 1;
      const defaultClass = isLast
        ? 'font-semibold text-ink-1 truncate max-w-[24rem]'
        : item.to
          ? 'hover:text-ink-1 truncate max-w-[16rem]'
          : 'truncate max-w-[16rem]';
      const itemClass = item.className ?? defaultClass;
      return (
        <Fragment key={item.key}>
          {idx > 0 && <span className="text-ink-3">/</span>}
          {item.to ? (
            <Link to={item.to} className={itemClass}>
              {item.label}
            </Link>
          ) : (
            <span className={itemClass} aria-current={isLast ? 'page' : undefined}>
              {item.label}
            </span>
          )}
        </Fragment>
      );
    })}
    {action}
  </nav>
);

export default BreadcrumbTrail;
