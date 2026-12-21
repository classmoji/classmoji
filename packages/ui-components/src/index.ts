/**
 * @classmoji/ui-components
 *
 * Shared UI components for classmoji applications.
 */

// Logo components
export { Logo } from './Logo/index.ts';

// Sandpack components
export {
  SandpackEmbed,
  SandpackRenderer,
  SandpackBlock,
  useSandpackSync,
  parseFromHtml,
  serializeToHtml,
  SANDPACK_TEMPLATES,
  SANDPACK_THEMES,
  SANDPACK_LAYOUTS,
  DEFAULT_FILES,
} from './Sandpack/index.ts';

// Media upload client — also reachable as `@classmoji/ui-components/upload`,
// which is what a browser bundle should import.
export { uploadMultipart, MultipartUploadError } from './upload/index.ts';
export type {
  MediaUploadOptions,
  MultipartUploadArgs,
  MultipartUploadErrorCode,
  MultipartUploadProgress,
  MultipartUploadResult,
} from './upload/index.ts';

// Design-system primitives (Phase 2 redesign)
export { Panel } from './Panel/index.ts';
export type { PanelProps } from './Panel/index.ts';

export { RolePill } from './RolePill/index.ts';
export type { RolePillProps, MembershipRole } from './RolePill/index.ts';

export { Pill } from './Pill/index.ts';
export type { PillProps, PillHue } from './Pill/index.ts';

export { LetterGradePill, letterGradeHue } from './LetterGradePill/index.ts';
export type { LetterGradePillProps } from './LetterGradePill/index.ts';

export { Button } from './Button/index.ts';
export type { ButtonProps, ButtonVariant } from './Button/index.ts';

export { Avatar, avatarSeed } from './Avatar/index.ts';
export type { AvatarProps } from './Avatar/index.ts';

export {
  CATEGORICAL_HUES,
  CATEGORICAL_FILL_BG,
  CATEGORICAL_TINT_CLASS,
  categoricalHueAt,
} from './categoricalColor.ts';

// Callout system
export { CalloutProvider, CalloutSlot, useCallout } from './Callout/index.ts';
export type {
  CalloutVariant,
  CalloutAction,
  CalloutPayload,
  CalloutHandle,
  ActiveCallout,
} from './Callout/index.ts';

// Icon library
export {
  Icon,
  IconHome,
  IconCalendar,
  IconCheck,
  IconCheckSquare,
  IconModule,
  IconFile,
  IconArrowRotate,
  IconCoin,
  IconBook,
  IconSettings,
  IconDocs,
  IconSupport,
  IconChevron,
  IconChevronR,
  IconArrowR,
  IconGithub,
  IconSearch,
  IconBell,
  IconPlus,
  IconSparkle,
  IconDiamond,
  IconClock,
  IconPeople,
  IconMessage,
  IconTerminal,
  IconDot,
  IconX,
  IconLogo,
} from './icons/index.tsx';
export type { IconProps } from './icons/index.tsx';
