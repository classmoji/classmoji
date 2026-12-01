import { useState } from 'react';
import { Popover } from 'antd';

import EmojiGradeOptions, { type GraderRepositoryAssignment } from './EmojiGradeOptions';

interface EmojiGraderProps {
  repositoryAssignment: GraderRepositoryAssignment;
  emojiMappings: Record<string, unknown>;
  /** Custom trigger (e.g. the submission's own grade badges) — clicking or
   * hovering it opens the same popover. Defaults to a plain "Grade" link, so
   * existing callers are unchanged. */
  children?: React.ReactNode;
}

/** "Grade": the grade options in a popover, opened by a real click — never
 * by hover, which would fight a custom trigger's own hover tooltip (e.g. the
 * grader's name on a grade badge). A multi-badge trigger centers the popover
 * on the whole row, not whichever badge was clicked — callers with more than
 * one badge to grade through want `EmojisDisplay`'s own per-badge popovers
 * instead (passing it `repositoryAssignment`/`emojiMappings` directly), not
 * this component, so the arrow lands on the badge that was actually clicked. */
const EmojiGrader = ({ repositoryAssignment, emojiMappings, children }: EmojiGraderProps) => {
  const [show, setShow] = useState(false);

  return (
    <Popover
      trigger="click"
      open={show}
      onOpenChange={setShow}
      placement="top"
      styles={{ container: { padding: '10px 12px' } }}
      content={
        <EmojiGradeOptions
          repositoryAssignment={repositoryAssignment}
          emojiMappings={emojiMappings}
          testId="emoji-grade-popover"
          className="flex flex-wrap gap-2 max-w-[23rem]"
        />
      }
    >
      {children ? (
        <span data-testid="emoji-grade-trigger" className="cursor-pointer inline-block">
          {children}
        </span>
      ) : (
        <button
          type="button"
          data-testid="emoji-grade-trigger"
          className="text-sm font-medium text-ink-1 hover:underline underline-offset-2 cursor-pointer"
        >
          Grade
        </button>
      )}
    </Popover>
  );
};

export default EmojiGrader;
