import { Link } from 'react-router';
import type { ComponentProps } from 'react';
import { IconArrowRight } from '@tabler/icons-react';

export type SeeAllLinkVariant = 'pill' | 'underline';

export interface SeeAllLinkProps extends ComponentProps<typeof Link> {
  variant?: SeeAllLinkVariant;
  /** Shows the trailing arrow icon. Default true. */
  icon?: boolean;
}

const VARIANT_CLASS: Record<SeeAllLinkVariant, string> = {
  pill: 'inline-flex items-center gap-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 px-3 py-1.5 rounded-full ring-1 ring-line hover:bg-nav-hover transition-colors',
  underline:
    'mt-3 self-start inline-flex items-center gap-1.5 text-xs font-semibold text-accent-ink! hover:underline underline-offset-2',
};

/**
 * A card's trailing "see everything" link — two genuinely different, each
 * internally-consistent looks coexisted on the same student dashboard before
 * extraction: a ring+pill (WeeklyCalendarCard, RetroTabsCard) and an
 * accent-underline link (UpNextCard). Kept as two variants rather than
 * forced to one, since both are real, deliberate looks.
 */
const SeeAllLink = ({
  variant = 'pill',
  icon = true,
  className,
  children,
  ...rest
}: SeeAllLinkProps) => {
  const classes = [VARIANT_CLASS[variant], className ?? ''].filter(Boolean).join(' ');
  return (
    <Link className={classes} {...rest}>
      {children}
      {icon && <IconArrowRight size={12} />}
    </Link>
  );
};

export default SeeAllLink;
