import { useEffect, useState } from 'react';
import { Button, Input, Modal, Tooltip } from 'antd';
import { IconMessage, IconMessagePlus } from '@tabler/icons-react';
import { useFetcher } from 'react-router';

import { STAFF_NOTE_MAX_CHARS } from '@classmoji/utils';

import { UserThumbnailView } from '~/components';

interface StaffNoteButtonProps {
  student: { name: string | null; login: string | null; avatar_url: string | null };
  /** The student's STUDENT membership in this classroom: the write target. */
  membershipId: string;
  note: string | null;
  /** The gradebook's own URL, the action's target (the submission panel may be open). */
  actionPath: string;
}

/**
 * The row's note button: the private staff note about one student, the same
 * note the student report shows. Filled when a note exists, with its text on
 * hover; opens a modal to write, change or clear it.
 */
const StaffNoteButton = ({ student, membershipId, note, actionPath }: StaffNoteButtonProps) => {
  const fetcher = useFetcher<{ success?: boolean; error?: string }>();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(note ?? '');
  const saving = fetcher.state !== 'idle';

  // Close once the save has landed; an error keeps the modal (and the draft) open.
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data?.success) setOpen(false);
  }, [fetcher.state, fetcher.data]);

  const openModal = () => {
    setDraft(note ?? '');
    setOpen(true);
  };
  const save = () =>
    fetcher.submit(
      { intent: 'update-comment', membership_id: membershipId, comment: draft },
      { method: 'post', encType: 'application/json', action: actionPath }
    );

  const hasNote = Boolean(note);
  const label = hasNote ? 'Edit private note' : 'Add private note';
  // The same informal "info" blue EventCard's meeting-link indicator and
  // RecentViewers already use (no dedicated token for it - not drift, just
  // was repeated here across both button states with a slightly different
  // literal each time; named once as a full class string per state instead,
  // since Tailwind needs the whole utility name present, not assembled).
  const noteButtonColor = hasNote
    ? 'text-blue-600 dark:text-blue-400'
    : 'text-ink-4 hover:text-blue-600 dark:hover:text-blue-400';

  return (
    <>
      <Tooltip
        title={hasNote ? <span className="whitespace-pre-line line-clamp-6">{note}</span> : label}
        placement="right"
      >
        <button
          type="button"
          onClick={openModal}
          aria-label={label}
          className={`shrink-0 cursor-pointer p-1 rounded transition-colors hover:bg-nav-hover ${noteButtonColor}`}
        >
          {hasNote ? <IconMessage size={16} /> : <IconMessagePlus size={16} />}
        </button>
      </Tooltip>
      <Modal
        title="Private note"
        open={open}
        // Held open while a save runs, so a refused save still shows its error.
        onCancel={() => !saving && setOpen(false)}
        destroyOnHidden
        footer={
          <div className="flex items-center gap-3">
            {fetcher.state === 'idle' && fetcher.data?.error && (
              <span className="text-xs text-red-500">{fetcher.data.error}</span>
            )}
            <span className="flex-1" />
            <Button onClick={() => setOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button
              type="primary"
              onClick={save}
              loading={saving}
              disabled={draft === (note ?? '')}
            >
              Save
            </Button>
          </div>
        }
      >
        <div className="py-3">
          <UserThumbnailView user={student} />
        </div>
        <p className="pb-3 text-sm text-ink-3">
          Only owners and teachers see this. It is never shown to the student.
        </p>
        <Input.TextArea
          aria-label={`Private note about ${student.name ?? student.login ?? 'this student'}`}
          rows={8}
          maxLength={STAFF_NOTE_MAX_CHARS}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          placeholder="Extensions agreed, conversations had, anything the next grader should know."
          autoFocus
        />
      </Modal>
    </>
  );
};

export default StaffNoteButton;
