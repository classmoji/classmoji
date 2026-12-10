import { useState } from 'react';
import { Popover } from 'antd';

import EmojiGradeOptions, { type GraderRepositoryAssignment } from './EmojiGradeOptions';
import GradingCallToAction from './GradingCallToAction';

interface EmojiGraderProps {
  repositoryAssignment: GraderRepositoryAssignment;
  emojiMappings: Record<string, unknown>;
  /** Custom trigger for the popover; omit for the default "to grade" link. */
  children?: React.ReactNode;
}

/** Click-triggered, not hover, so it doesn't fight a custom trigger's own
 * hover tooltip. Callers with more than one badge should use
 * `EmojisDisplay`'s own per-badge popovers instead. */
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
        <span data-testid="emoji-grade-trigger" className="inline-block">
          <GradingCallToAction>to grade</GradingCallToAction>
        </span>
      )}
    </Popover>
  );
};

export default EmojiGrader;
