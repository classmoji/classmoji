import { IconChevron } from '@classmoji/ui-components';

interface ProfilePillTriggerProps {
  avatarUrl?: string | null;
  /** The avatar `<img>`'s alt text (also used as the fallback-initials label's source). */
  avatarAlt: string;
  /** Shown instead of the avatar image when there isn't one. */
  initials: string;
  ariaLabel?: string;
  dataOnboarding?: string;
}

/** The profile-pill button `ProfileDropdown` opens on: avatar (or initials)
 * plus a chevron, in a pill. Shared by the signed-in UserHeader and the
 * logged-out landing AppBar, which previously hand-rolled it separately.
 * Pass as `ProfileDropdown`'s child. */
const ProfilePillTrigger = ({
  avatarUrl,
  avatarAlt,
  initials,
  ariaLabel,
  dataOnboarding,
}: ProfilePillTriggerProps) => (
  <button
    type="button"
    aria-label={ariaLabel}
    data-onboarding={dataOnboarding}
    className="flex items-center gap-2 py-0.5 pl-0.5 pr-2.5 rounded-full border border-line bg-panel hover:bg-panel-hover cursor-pointer ml-1 transition-colors text-sm"
  >
    {avatarUrl ? (
      <img src={avatarUrl} alt={avatarAlt} className="w-7 h-7 rounded-full" />
    ) : (
      <span
        className="w-7 h-7 rounded-full grid place-items-center text-white text-xs font-semibold"
        style={{ background: 'linear-gradient(135deg, oklch(80% 0.1 310), oklch(60% 0.18 310))' }}
      >
        {initials}
      </span>
    )}
    <IconChevron size={13} />
  </button>
);

export default ProfilePillTrigger;
