import { forwardRef } from 'react';
import type { ButtonHTMLAttributes } from 'react';
import { IconChevron } from '@classmoji/ui-components';

interface ProfilePillTriggerProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  avatarUrl?: string | null;
  /** The avatar `<img>`'s alt text (also used as the fallback-initials label's source). */
  avatarAlt: string;
  /** Shown instead of the avatar image when there isn't one. */
  initials: string;
  ariaLabel?: string;
  dataOnboarding?: string;
  /** Override the default hover fill, for a caller whose surrounding chrome
   * uses a different hover token (the landing AppBar's nav-hover, not the
   * signed-in header's panel-hover). */
  hoverClassName?: string;
}

/** The profile-pill button `ProfileDropdown` opens on: avatar (or initials)
 * plus a chevron, in a pill. Shared by the signed-in UserHeader and the
 * logged-out landing AppBar, which previously hand-rolled it separately.
 * Pass as `ProfileDropdown`'s child — `ProfileDropdown`'s Popover clones this
 * element to inject its own hover handlers/ref, so this forwards both. */
const ProfilePillTrigger = forwardRef<HTMLButtonElement, ProfilePillTriggerProps>(
  function ProfilePillTrigger(
    {
      avatarUrl,
      avatarAlt,
      initials,
      ariaLabel,
      dataOnboarding,
      hoverClassName = 'hover:bg-panel-hover',
      className,
      ...rest
    },
    ref
  ) {
    return (
      <button
        ref={ref}
        type="button"
        aria-label={ariaLabel}
        data-onboarding={dataOnboarding}
        {...rest}
        className={`flex items-center gap-2 py-0.5 pl-0.5 pr-2.5 rounded-full border border-line bg-panel ${hoverClassName} cursor-pointer ml-1 transition-colors text-sm ${className ?? ''}`}
      >
        {avatarUrl ? (
          <img src={avatarUrl} alt={avatarAlt} className="w-7 h-7 rounded-full" />
        ) : (
          <span
            className="w-7 h-7 rounded-full grid place-items-center text-white text-xs font-semibold"
            style={{
              background: 'linear-gradient(135deg, oklch(80% 0.1 310), oklch(60% 0.18 310))',
            }}
          >
            {initials}
          </span>
        )}
        <IconChevron size={13} />
      </button>
    );
  }
);

export default ProfilePillTrigger;
