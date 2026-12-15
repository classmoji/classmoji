import { useState } from 'react';
import { isPlaceholderAvatar } from '@classmoji/utils';

const COLORS = [
  'bg-pink-500',
  'bg-orange-500',
  'bg-teal-500',
  'bg-indigo-500',
  'bg-fuchsia-500',
  'bg-green-500',
  'bg-blue-500',
  'bg-rose-500',
];

const pickColor = (seed: string) => {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  return COLORS[Math.abs(hash) % COLORS.length];
};

const getInitials = (name?: string | null, login?: string | null) => {
  const source = (name || login || '').trim();
  if (!source) return '?';
  // Words that start with a letter or digit, so "Avery (TA)" reads "A", not "A(".
  const parts = source.split(/\s+/).filter(p => /^[\p{L}\p{N}]/u.test(p));
  const initials = parts
    .map(p => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
  return initials || source.slice(0, 1).toUpperCase();
};

/**
 * The `seed` for a person's avatar: their user id when they have no login (or
 * slug) to hash, as a learner an LMS launch enrolled has none, so two of them
 * with one name get their own colours; otherwise nothing, and the login seeds
 * it as before.
 */
export const avatarSeed = (
  person?: {
    id?: string | null;
    login?: string | null;
    slug?: string | null;
  } | null
): string | null => (person?.login || person?.slug ? null : (person?.id ?? null));

export interface AvatarProps {
  login?: string | null;
  image?: string | null;
  name?: string | null;
  /** Seeds the color hash instead of `login`/`name`, so two people who'd
   * otherwise hash to the same color (e.g. a TA shown next to their own
   * student record) can be told apart. */
  seed?: string | null;
  size?: number;
  className?: string;
  /** Ring shown on an image avatar only; an initials avatar always gets its
   * own fixed ring. */
  ringClassName?: string;
}

/**
 * A person's avatar — initials by default, or a cropped image, with a
 * broken-image fallback back to initials. This is the one real avatar
 * component (ported from `UserAvatar.tsx`, which duplicated it with zero
 * call sites); see DESIGN.md's Avatar section.
 */
export const Avatar = ({
  login,
  image,
  name,
  seed,
  size = 32,
  className = '',
  ringClassName = 'ring-1 ring-gray-200 dark:ring-gray-700',
}: AvatarProps) => {
  // Remember which src failed, so a new image gets its own chance to load.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const initials = getInitials(name, login);
  const color = pickColor(seed || login || name || 'x');
  const style = { width: size, height: size };
  const fontSize = Math.max(10, Math.round(size * 0.38));

  // No image, the generic default silhouette, or a URL that failed to load:
  // draw initials rather than a stock icon or the browser's broken image.
  const src = isPlaceholderAvatar(image) ? null : image;
  if (!src || failedSrc === src) {
    return (
      <div
        style={{ ...style, fontSize }}
        className={`rounded-full ${color} text-white flex items-center justify-center font-bold flex-shrink-0 ring-1 ring-black/5 dark:ring-white/10 ${className}`}
      >
        {initials}
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={name || login || ''}
      onError={() => setFailedSrc(src)}
      style={style}
      className={`rounded-full ${ringClassName} flex-shrink-0 object-cover ${className}`}
    />
  );
};
