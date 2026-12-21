import { useState } from 'react';
import { Button, Modal, Tooltip } from 'antd';
import { IconMessageFilled } from '@tabler/icons-react';

/**
 * A free-form note, icon-only — a filled message bubble that opens a
 * read-only popup with the text; nothing shown without one. The token log's
 * own Note column and the regrade/resubmit tab's My Comment/Grader Reply
 * columns all render through this, so the icon, tooltip and modal can't
 * drift apart.
 */
const NoteButton = ({
  note,
  title = 'Note',
  meta,
  testId,
}: {
  note: string;
  /** The modal's own heading — its column's heading, so a table with more
   * than one Note-style column (My Comment, Grader Reply) never shows the
   * same generic "Note" for both. Defaults to "Note" for a table with only one. */
  title?: string;
  /** An optional byline above the note — who wrote it and when, for a
   * Grader Reply (its own author isn't the column's own viewer, unlike My
   * Comment, where it's always the student reading their own words). */
  meta?: string;
  testId?: string;
}) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Tooltip title="Read note">
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Read note"
          data-testid={testId}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-(--accent) transition-colors hover:bg-panel-hover"
        >
          <IconMessageFilled size={17} />
        </button>
      </Tooltip>
      <Modal
        title={title}
        open={open}
        onCancel={() => setOpen(false)}
        footer={<Button onClick={() => setOpen(false)}>Close</Button>}
      >
        {meta && <div className="mb-2 text-xs text-ink-3">{meta}</div>}
        <p className="m-0 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-1">
          {note}
        </p>
      </Modal>
    </>
  );
};

export default NoteButton;
