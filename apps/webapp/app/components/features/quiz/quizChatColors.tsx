import { BulbOutlined, RocketOutlined, TrophyOutlined } from '@ant-design/icons';
import type { ReactNode } from 'react';

/**
 * Categorical and gradient colors used across the quiz-chat subsystem
 * (QuizChat, QuizMessageList, QuizResults, QuizEvaluation, StepList): fixed
 * hex, the same in both themes, previously hand-copied at each call site.
 * None of these are theme-dependent, so none map onto the app's semantic hue
 * tokens — centralized here only to remove the duplication. A step or tool
 * icon with one clear, stable meaning (course material, code analysis, a
 * file read) is not here: it uses a real hue token (text-teal-ink,
 * text-indigo-ink, text-mint-ink) at its call site instead. This object is
 * what is left: an arbitrary disambiguation palette for several other
 * diagnostic tool types with no natural single-word category between them.
 */
export const TOOL_ICON_COLORS = {
  githubTree: '#06b6d4',
  synthesize: '#8b5cf6',
  bash: '#f59e0b',
  grep: '#f97316',
  glob: '#6366f1',
  default: '#8c8c8c',
} as const;

/** The 5-tier score/percentage gradient (QuizResults, QuizEvaluation). */
const SCORE_COLORS = {
  excellent: '#52c41a',
  good: '#1890ff',
  fair: '#faad14',
  needsWork: '#fa8c16',
  poor: '#f5222d',
};

export const scoreColor = (percentage: number): string => {
  if (percentage >= 90) return SCORE_COLORS.excellent;
  if (percentage >= 70) return SCORE_COLORS.good;
  if (percentage >= 50) return SCORE_COLORS.fair;
  if (percentage >= 30) return SCORE_COLORS.needsWork;
  return SCORE_COLORS.poor;
};

export const gradeIcon = (score: number | undefined) => {
  if ((score ?? 0) >= 3) {
    return <TrophyOutlined style={{ fontSize: 24, color: SCORE_COLORS.excellent }} />;
  }
  if ((score ?? 0) >= 2) {
    return <BulbOutlined style={{ fontSize: 24, color: SCORE_COLORS.good }} />;
  }
  return <RocketOutlined style={{ fontSize: 24, color: SCORE_COLORS.fair }} />;
};

/** The [QUESTION_COMPLETE] note avatar (📝), identical in both themes. */
export const NOTE_AVATAR_BG = '#fffdf5';
export const NOTE_AVATAR_BORDER = '#ffd66b';

/** Inline-code text color inside the transcript, identical in meaning (not an alert) in both themes. */
export const INLINE_CODE_TEXT_COLOR = { light: '#eb5757', dark: '#f87171' };
/** Same pair as a Tailwind className, for a call site that renders it via markdown-component
 * classNames (QuizChat) rather than a JS-computed inline style (QuizMessageList). */
export const INLINE_CODE_TEXT_CLASS = 'text-[#eb5757] dark:text-[#f87171]';

/**
 * The quiz-results banners (message-limit notice, "Quiz Complete!", "Learning
 * Journey"): QuizResults and QuizEvaluation render the same three, so the
 * markup is shared rather than copied. Replaces antd's own Alert, whose
 * `type="info"`/`type="success"` paint from antd's un-themed palette instead
 * of our tokens. Built on `.cm-banner` (ui-components/styles/components.css),
 * the app's one page-banner primitive (LockedBanner, ImpersonationBanner,
 * ImportProgressBanner) — only its mint/indigo tones are new here, added
 * alongside the existing amber/accent/rose ones, not a second mechanism.
 */
export const QuizBanner = ({
  hue,
  icon,
  title,
  description,
  dataTestId,
  className,
}: {
  hue: 'mint' | 'indigo';
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  dataTestId?: string;
  className?: string;
}) => (
  <div
    data-testid={dataTestId}
    className={`cm-banner cm-banner-${hue} !flex-col !items-start ${className ?? ''}`}
  >
    <div className="flex items-center gap-2 font-medium text-ink-0">
      {icon}
      {title}
    </div>
    {description && <div className="text-ink-2">{description}</div>}
  </div>
);
