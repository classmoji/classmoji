import { Select, Tooltip } from 'antd';
import { useFetcher } from 'react-router';

import type { LetterGradeMappingEntry } from '@classmoji/utils';

interface LetterOverrideCellProps {
  /** The student's STUDENT membership in this classroom: the write target. */
  membershipId: string;
  override: string | null;
  /** The letter computed from the breakpoints, the Letter column's value. */
  computed: string | null;
  letterGradeMappings: readonly LetterGradeMappingEntry[];
  /** The gradebook's own URL, the action's target (the submission panel may be open). */
  actionPath: string;
}

/**
 * The Override column's cell: the student's final letter override, picked from
 * the classroom's own letters, saved as soon as it changes. Empty means the
 * computed letter stands. The same override the student report sets.
 */
const LetterOverrideCell = ({
  membershipId,
  override,
  computed,
  letterGradeMappings,
  actionPath,
}: LetterOverrideCellProps) => {
  const fetcher = useFetcher<{ success?: boolean; error?: string }>();

  // Show the choice at once while it saves; the revalidated row takes over after.
  const pending = fetcher.json as { letter_grade?: string } | undefined;
  const value =
    fetcher.state !== 'idle' && pending ? (pending.letter_grade ?? '') : (override ?? '');
  const error = fetcher.state === 'idle' ? fetcher.data?.error : undefined;

  const save = (next: string) =>
    fetcher.submit(
      { membership_id: membershipId, letter_grade: next },
      { method: 'post', encType: 'application/json', action: actionPath }
    );

  return (
    <Tooltip title={error}>
      <Select
        size="small"
        variant="borderless"
        aria-label="Letter override"
        value={value}
        onChange={save}
        status={error ? 'error' : undefined}
        popupMatchSelectWidth={false}
        className="w-full"
        options={[
          // As on the student report: no override, the computed letter stands.
          { value: '', label: computed ? `Computed (${computed})` : 'Computed' },
          ...letterGradeMappings.map(m => ({ value: m.letter_grade, label: m.letter_grade })),
        ]}
        labelRender={({ value: v }) =>
          v ? (
            <span className="px-1.5 py-0.5 rounded text-[11px] font-bold bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
              {String(v)}
            </span>
          ) : (
            <span className="text-ink-4">–</span>
          )
        }
      />
    </Tooltip>
  );
};

export default LetterOverrideCell;
