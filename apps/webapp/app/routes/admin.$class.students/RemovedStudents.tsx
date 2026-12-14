import { Avatar, Button, Panel, Pill } from '@classmoji/ui-components';
import { useGlobalFetcher } from '~/hooks';

export interface RemovedStudent {
  userId: string;
  name: string | null;
  image: string | null;
  /** When the removal blocked them (ISO string once serialized). */
  removedAt: string | Date;
  /** Still enrolled: the removal has not finished. */
  hasMembership: boolean;
}

/**
 * "Removed students": the students a removal blocked from joining this class
 * from an LMS course (LTI launches). Shown to the OWNER only, on the /admin
 * prefix. "Let back in" lifts the block; adding the student back on the roster
 * lifts it too.
 */
const RemovedStudents = ({ students }: { students: RemovedStudent[] }) => {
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
        A removed student cannot join this class from an LMS course until you let them back in.
      </p>
      <ul className="mt-4 divide-y divide-line">
        {students.map(student => (
          <li key={student.userId} className="flex items-center gap-3 py-3">
            <Avatar image={student.image} name={student.name} size={32} />
            <div className="flex flex-col min-w-0 flex-1">
              <span className="text-sm font-medium text-ink-1 truncate">
                {student.name || 'Unnamed student'}
              </span>
              <span className="text-xs text-ink-3">
                Removed {new Date(student.removedAt).toLocaleDateString()}
              </span>
            </div>
            {student.hasMembership && <Pill hue="amber">Removal pending</Pill>}
            <Button onClick={() => letBackIn(student)}>Let back in</Button>
          </li>
        ))}
      </ul>
    </Panel>
  );
};

export default RemovedStudents;
