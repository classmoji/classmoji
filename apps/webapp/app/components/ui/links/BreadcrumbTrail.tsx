import { Fragment } from 'react';
import BackButton from '~/components/ui/buttons/BackButton';
import TextLink from '~/components/ui/links/TextLink';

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
  /** An icon between the Back chevron and the first crumb — the repository/
   * module-detail routes' own convention, pre-dating this component. Omit
   * for a trail with no leading icon (the original 5 call sites). */
  icon?: React.ReactNode;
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
 * literal gray for the text. One look here: `/` as the separator (the admin
 * pages' own convention, already consistent with itself across three
 * routes), the terminal crumb bold ink, every interactive crumb the shared
 * `TextLink` (accent, underline on hover) — the same look as any other
 * in-prose link — with `BackButton`'s chevron matching it on hover rather
 * than its own ink-token default, so the chevron and the label it precedes
 * never split into two colors. `admin.$class.repos_.$title`, `admin.$class.
 * modules_.$module` and `admin.$class.repos_.form` later turned out to be a
 * second, near-identical reinvention of this same trail, with a leading
 * icon the original 5 never had — the `icon` prop covers that shape too,
 * rather than a second component.
 */
const BreadcrumbTrail = ({
  backLabel,
  onBack,
  icon,
  items,
  action,
  className = '',
}: BreadcrumbTrailProps) => (
  <nav
    aria-label="Breadcrumb"
    className={`flex items-center gap-1.5 mt-2 mb-3 text-sm text-ink-2 flex-wrap ${className}`}
  >
    <BackButton onClick={onBack} label={backLabel} className="hover:text-accent" />
    {icon}
    {items.map((item, idx) => {
      const isLast = idx === items.length - 1;
      const defaultClass = isLast
        ? 'font-semibold text-ink-1 truncate max-w-[24rem]'
        : 'truncate max-w-[16rem]';
      const itemClass = item.className ?? defaultClass;
      return (
        <Fragment key={item.key}>
          {idx > 0 && <span className="text-ink-3">/</span>}
          {item.to ? (
            // important: antd injects a global, unlayered `a { color }` rule
            // (confirmed live, :where(...) selector, zero specificity but
            // still unlayered) that beats any plain Tailwind color utility
            // on a bare `<a>`/`<Link>` regardless of specificity — the same
            // reason TextLink's own `important` prop exists. Without it, a
            // crumb link just shows antd's colorLink (ink by design), not
            // its own `text-accent`.
            <TextLink to={item.to} className={itemClass} important>
              {item.label}
            </TextLink>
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
