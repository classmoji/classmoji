import { Avatar, avatarSeed, Button, Panel, Pill } from '@classmoji/ui-components';
import { useGlobalFetcher } from '~/hooks';

export interface RemovedStudent {
  userId: string;
  name: string | null;
  image: string | null;
  /** When the removal blocked them (ISO string once serialized). */
  removedAt: string | Date;
  /** Still enrolled: the removal has not finished. */
  hasMembership: boolean;
  /** On the teaching team: the block takes effect once their staff role goes. */
  staff: boolean;
}

/**
 * "Removed students": the students whose account, and any LMS login linked to
 * it here, a removal blocked from this class (LTI launches and the class
 * invite link). Shown to the OWNER only, on the /admin
 * prefix. "Let back in" lifts the block; adding the student back on the roster
 * lifts it too.
 */
const RemovedStudents = ({
  students,
  lmsLinked,
  inviteLinkOn,
}: {
  students: RemovedStudent[];
  /** The class is linked to an LMS course: the LMS side is said only then. */
  lmsLinked: boolean;
  /** The class invite link is on: a new account could join by it. */
  inviteLinkOn: boolean;
}) => {
  const { fetcher, notify } = useGlobalFetcher();

  const letBackIn = (student: RemovedStudent) => {
    notify('LIFT_BLOCK', 'Letting them back in...');
    fetcher!.submit(
      { userId: student.userId },
      { method: 'post', action: '?/liftBlock', encType: 'application/json' }
    );
  };

  return (
    <Panel className="shadow-sm p-5 sm:p-6 mt-4">
      <h2 className="text-base font-semibold text-ink-1">Removed students</h2>
      <p className="text-sm text-ink-3 mt-1">
        {lmsLinked
          ? 'Their Classmoji account, and any LMS login linked to it here, stays blocked until you let them back in or add them back. Someone still in the LMS course could join with a new account, so remove them there too.'
          : 'Their Classmoji account stays blocked until you let them back in or add them back.'}
        {!lmsLinked &&
          inviteLinkOn &&
          ' While the invite link is on, they could join again with a new account.'}{' '}
        For someone on the teaching team this applies once they are no longer on it.
      </p>
      <ul className="mt-4 divide-y divide-line">
        {students.map(student => (
          <li key={student.userId} className="flex items-center gap-3 py-3">
            <div className="shrink-0">
              <Avatar
                image={student.image}
                name={student.name}
                seed={avatarSeed({ id: student.userId })}
                size={32}
              />
            </div>
            {/* The name takes the room left; the date and pills wrap under it,
                so the button stays in view at any width. */}
            <div className="min-w-0 flex-1">
              <span
                className="block text-sm font-medium text-ink-1 truncate"
                title={student.name || undefined}
              >
                {student.name || 'Unnamed student'}
              </span>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-xs text-ink-3">
                  Removed {new Date(student.removedAt).toLocaleDateString()}
                </span>
                {student.staff && <Pill hue="indigo">On the teaching team</Pill>}
                {student.hasMembership && <Pill hue="amber">Removal pending</Pill>}
              </div>
            </div>
            <div className="shrink-0">
              <Button onClick={() => letBackIn(student)}>Let back in</Button>
            </div>
          </li>
        ))}
      </ul>
    </Panel>
  );
};

export default RemovedStudents;
