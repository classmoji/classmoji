import { useEffect, useRef, useState } from 'react';
import dayjs from 'dayjs';
import { Link, useParams } from 'react-router';
import { motion, useReducedMotion } from 'framer-motion';
import { IconExternalLink } from '@tabler/icons-react';
import type { StudentCourseworkRow } from '@classmoji/services';
import Emoji from '~/components/ui/display/Emoji';
import QuizGradeEmoji, { CountedEmoji } from '~/components/features/quiz/QuizGradeEmoji';
import TokenExtensionPopover from '~/components/features/TokenExtensionPopover';
import { CommitCount } from '~/components/features/analytics';
import {
  CourseworkStatusPill,
  CourseworkTypeTag,
  opensLabel,
} from '~/components/features/assignments/CourseworkTags';
import CourseworkMaterials, {
  type CourseworkMaterial,
} from '~/components/features/assignments/CourseworkMaterials';
import { StudentFeedbackLine } from '~/components/features/assignments/SubmissionFeedback';
import { POP_SPRING } from '~/utils/motion';
import { formatDeadline } from './formatDeadline';
import { useGitWeb } from '~/hooks/useGitWeb';
import { extensionNote } from './extensionNote';

const NOTE_TONE = {
  info: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300',
  good: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300',
} as const;

/** The Current / Completed split: a done row is submitted, completed or closed. */
export type AssignmentStatus = 'current' | 'completed';

type TabKey = 'current' | 'scheduled' | 'completed' | 'all';

/** A coursework row with the published pages and decks linked to its assignment. */
/** A coursework row as the page receives it: no quiz percentage (`score`), only its emoji (E1). */
type CourseworkRow = Omit<StudentCourseworkRow, 'score'>;
export type AssignmentRow = CourseworkRow & {
  materials: CourseworkMaterial[];
};

interface AssignmentsTabsCardProps {
  rows: AssignmentRow[];
  balance: number;
  /** The tab shown first; Current unless said otherwise. */
  initialTab?: TabKey;
  /**
   * An assignment to show: its tab is opened and its row scrolled to and
   * marked. Where a notification's link lands (`?assignment=<id>`).
   */
  focusAssignmentId?: string | null;
}

const TAB_ORDER: { key: TabKey; label: string }[] = [
  { key: 'current', label: 'Current' },
  // Shown only when something is scheduled.
  { key: 'scheduled', label: 'Scheduled' },
  { key: 'completed', label: 'Completed' },
  { key: 'all', label: 'All' },
];

const moduleTypeLabel: Record<string, string> = {
  INDIVIDUAL: 'Individual',
  GROUP: 'Group',
};

const emptyCopy: Record<TabKey, string> = {
  current: 'No current assignments. You’re all caught up.',
  scheduled: 'Nothing scheduled.',
  completed: 'Nothing completed yet.',
  all: 'No assignments yet.',
};

const Dash = () => <span className="text-gray-400 dark:text-gray-600">—</span>;

const attemptsLine = (row: CourseworkRow) => {
  if (row.attemptsUsed === null) return null;
  const used = row.attemptsUsed;
  if (!row.maxAttempts) return `${used} ${used === 1 ? 'attempt' : 'attempts'} used`;
  return `${used} of ${row.maxAttempts} ${row.maxAttempts === 1 ? 'attempt' : 'attempts'} used`;
};

/** The row's title, linked to where the student does the work. */
const TitleLink = ({ row }: { row: CourseworkRow }) => {
  const web = useGitWeb();
  const className =
    'inline-flex items-center gap-1.5 font-medium text-ink-0! hover:underline underline-offset-2';
  if (!row.href) return <span className="font-medium text-ink-0">{row.title}</span>;
  if (!row.external) {
    return (
      <Link to={row.href} className={className}>
        {row.title}
      </Link>
    );
  }
  const title =
    row.type === 'FORM'
      ? 'Open the form'
      : row.repo?.issueUrl
        ? `Open the ${web.label} issue for this assignment`
        : 'Open the repository you submit this in';
  return (
    <a href={row.href} target="_blank" rel="noreferrer" title={title} className={className}>
      <span>{row.title}</span>
      <IconExternalLink size={13} className="shrink-0 text-gray-400 dark:text-gray-500" />
    </a>
  );
};

const AssignmentsTabsCard = ({
  rows,
  balance,
  initialTab = 'current',
  focusAssignmentId = null,
}: AssignmentsTabsCardProps) => {
  const web = useGitWeb();
  const reducedMotion = useReducedMotion();
  const { class: classSlug } = useParams();

  // A scheduled row (published, opening later) has its own tab. Any other
  // untracked row (a PUBLIC form, open or closed) is neither still to do nor
  // done for this student: it is listed under All only.
  const tabOf = (row: CourseworkRow): Exclude<TabKey, 'all'> | null =>
    row.status === 'SCHEDULED'
      ? 'scheduled'
      : !row.tracked
        ? null
        : row.done
          ? 'completed'
          : 'current';

  const focused = focusAssignmentId
    ? (rows.find(r => r.assignmentId === focusAssignmentId) ?? null)
    : null;
  const [active, setActive] = useState<TabKey>(focused ? (tabOf(focused) ?? 'all') : initialTab);
  const focusedRow = useRef<HTMLTableRowElement | null>(null);
  useEffect(() => {
    focusedRow.current?.scrollIntoView({ block: 'center' });
  }, []);

  const counts: Record<TabKey, number> = {
    current: rows.filter(r => tabOf(r) === 'current').length,
    scheduled: rows.filter(r => tabOf(r) === 'scheduled').length,
    completed: rows.filter(r => tabOf(r) === 'completed').length,
    all: rows.length,
  };
  const tabs = TAB_ORDER.filter(tab => tab.key !== 'scheduled' || counts.scheduled > 0);

  const filtered = active === 'all' ? rows : rows.filter(r => tabOf(r) === active);

  return (
    <div className="h-full flex flex-col">
      <div data-tour="assignments-tabs" className="flex -mb-px relative">
        {tabs.map(({ key, label }, idx) => {
          const isActive = key === active;
          const baseZ = tabs.length - idx;
          const zStyle = { zIndex: isActive ? 10 : baseZ };
          return (
            <button
              key={key}
              type="button"
              onClick={() => setActive(key)}
              style={
                isActive
                  ? { ...zStyle, color: 'var(--accent)', borderTopColor: 'var(--accent)' }
                  : zStyle
              }
              className={`relative px-4 py-2 text-sm font-medium rounded-t-2xl border transition-colors ${
                idx > 0 ? '-ml-2' : ''
              } ${
                isActive
                  ? 'bg-panel border-line border-b-transparent'
                  : 'bg-nav-hover text-ink-3 border-line hover:text-gray-800 dark:hover:text-gray-200'
              }`}
            >
              {label}
              <span
                className={`ml-2 text-xs tabular-nums ${isActive ? 'text-ink-3' : 'text-ink-4'}`}
              >
                {counts[key]}
              </span>
            </button>
          );
        })}
      </div>

      <section className="flex-1 rounded-2xl rounded-tl-none bg-panel border border-line min-h-[calc(100vh-10rem)] flex flex-col">
        {filtered.length === 0 ? (
          <div className="flex-1 flex items-center justify-center py-16 text-sm text-ink-3">
            {emptyCopy[active]}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs font-semibold tracking-[0.08em] uppercase text-ink-3">
                <tr className="border-b border-line">
                  <th className="text-left px-4 py-3 font-semibold w-[1%]">Type</th>
                  <th className="text-left px-4 py-3 font-semibold">Assignment</th>
                  <th className="text-left px-4 py-3 font-semibold">Status</th>
                  <th className="text-left px-4 py-3 font-semibold hidden lg:table-cell">Grade</th>
                  <th className="text-left px-4 py-3 font-semibold hidden lg:table-cell">
                    Graders
                  </th>
                  <th className="text-left px-4 py-3 font-semibold hidden sm:table-cell">
                    Deadline
                  </th>
                  <th className="px-4 py-3" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {filtered.map(row => {
                  // Only a row still to do counts down to (or past) its date.
                  // One that has not opened, or is not in the student's repo
                  // yet, shows the plain date: nothing is overdue on it.
                  const unopened = row.status === 'SCHEDULED' || row.status === 'PREPARING';
                  const tab: AssignmentStatus =
                    !unopened && tabOf(row) === 'current' ? 'current' : 'completed';
                  const isFocused = row.assignmentId === focusAssignmentId;
                  const repo = row.repo;
                  const canRequestRegrade =
                    !!repo && row.done && repo.gradesReleased && !!classSlug;
                  // Late by the hours left after any the student bought: a
                  // repo still open counts up to now, a submitted one is fixed
                  // at its submission's time, a quiz is late by the attempt
                  // that counts. A quiz with no completed attempt past its
                  // (extended) due date is missing instead.
                  const isLate = row.numLateHours > 0 && !row.isLateOverride;
                  // Where Extend is offered, and what it buys hours on, is the
                  // row's (studentCoursework): a repo submission or a quiz.
                  const extendTarget = row.extend;
                  // The date stays the assignment's own; a note under it says
                  // what the hours bought did.
                  const note =
                    row.type === 'FORM'
                      ? null
                      : extensionNote({
                          deadline: row.deadline,
                          done: row.done,
                          extensionHours: row.extensionHours,
                          numLateHours: row.numLateHours,
                          isLateOverride: row.isLateOverride,
                          closedAt: row.submittedAt,
                        });
                  const meta = [
                    row.module.title,
                    row.isExtraCredit ? 'Extra credit' : null,
                    attemptsLine(row),
                  ].filter(Boolean);

                  return (
                    <tr
                      key={row.assignmentId}
                      ref={isFocused ? focusedRow : undefined}
                      className={`border-b last:border-b-0 border-stone-100 dark:border-neutral-800/70 hover:bg-stone-50/70 dark:hover:bg-neutral-800/40 transition-colors align-top ${
                        isFocused ? 'bg-indigo-50/70 dark:bg-indigo-500/10' : ''
                      }`}
                    >
                      <td className="px-4 py-3">
                        <CourseworkTypeTag type={row.type} />
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-0.5 min-w-0">
                          <TitleLink row={row} />
                          <span className="text-xs text-ink-3">{meta.join(' · ')}</span>
                          <CourseworkMaterials materials={row.materials} />
                          {repo && (
                            // The student's own repository: the only place they
                            // reach it, with its commits and the kind of repo.
                            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-gray-600 dark:text-gray-300">
                              {repo.repoUrl ? (
                                <a
                                  href={repo.repoUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  title={`Open your repository on ${web.label}`}
                                  className="inline-flex items-center gap-1 max-w-[14rem] text-gray-700! dark:text-gray-200! hover:text-ink-0! hover:underline underline-offset-2 transition-colors"
                                >
                                  <span className="truncate">
                                    {repo.repositoryTitle || 'Repository'}
                                  </span>
                                  <IconExternalLink
                                    size={12}
                                    className="shrink-0 text-gray-400 dark:text-gray-500"
                                  />
                                </a>
                              ) : (
                                <span className="truncate max-w-[14rem]">
                                  {repo.repositoryTitle || '—'}
                                </span>
                              )}
                              {repo.commitCount !== null && (
                                <CommitCount snapshot={{ total_commits: repo.commitCount }} />
                              )}
                              {repo.moduleType && (
                                <span className="text-ink-3">
                                  {moduleTypeLabel[repo.moduleType] ??
                                    repo.moduleType.charAt(0) +
                                      repo.moduleType.slice(1).toLowerCase()}
                                </span>
                              )}
                            </span>
                          )}
                          {/* Built by studentFeedbackView: null until grades are released. */}
                          {repo?.feedback && (
                            <StudentFeedbackLine feedback={repo.feedback} title={row.title} />
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {row.status === null ? (
                          <Dash />
                        ) : (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {row.status === 'SUBMITTED' || row.status === 'COMPLETED' ? (
                              <motion.span
                                initial={reducedMotion ? false : { scale: 0.6, opacity: 0 }}
                                animate={{ scale: 1, opacity: 1 }}
                                transition={POP_SPRING}
                                className="inline-flex"
                              >
                                <CourseworkStatusPill status={row.status} />
                              </motion.span>
                            ) : row.status === 'SCHEDULED' ? (
                              <CourseworkStatusPill
                                status={row.status}
                                label={opensLabel(row.opensAt)}
                              />
                            ) : row.status === 'PREPARING' && row.teamHref ? (
                              <CourseworkStatusPill status={row.status} label="Needs a team" />
                            ) : (
                              <CourseworkStatusPill status={row.status} />
                            )}
                            {isLate && (
                              <span className="inline-flex items-center text-xs font-semibold px-2 py-0.5 rounded-full bg-orange-500/15 text-orange-700 dark:text-orange-300">
                                {row.numLateHours}h late
                              </span>
                            )}
                            {row.missing && (
                              <span className="inline-flex items-center text-xs font-semibold px-2 py-0.5 rounded-full bg-red-500/15 text-red-700 dark:text-red-300">
                                Missing
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 hidden lg:table-cell">
                        {repo ? (
                          // A released grade shows whether or not the student
                          // has submitted: staff can grade an open assignment
                          // (a zero, an extension), and hiding it read as "no
                          // grade".
                          repo.gradesReleased && repo.grades.length > 0 ? (
                            <div className="flex items-center gap-1">
                              {repo.grades.slice(0, 4).map((g, idx) => (
                                <Emoji key={g.id ?? idx} emoji={g.emoji} fontSize={18} />
                              ))}
                            </div>
                          ) : row.done ? (
                            <span className="text-xs text-ink-3">Pending</span>
                          ) : (
                            <Dash />
                          )
                        ) : row.scoreEmoji ? (
                          // A quiz: the counting attempt's grade as the
                          // classroom's emoji, never the number (E1), with the
                          // original beside it when staff adjusted it (D6),
                          // and what it counts for after the late penalty
                          // (the late chip is in the status column).
                          <span className="inline-flex items-center gap-1.5">
                            <QuizGradeEmoji
                              emoji={row.scoreEmoji}
                              originalEmoji={row.originalScoreEmoji ?? null}
                              adjusted={row.adjusted === true}
                            />
                            <CountedEmoji emoji={row.countedScoreEmoji} />
                          </span>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      <td className="px-4 py-3 hidden lg:table-cell text-gray-600 dark:text-gray-300">
                        {repo?.gradersSummary ? (
                          <span className="block truncate max-w-[10rem]">
                            {repo.gradersSummary}
                          </span>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      <td className="px-4 py-3 hidden sm:table-cell whitespace-nowrap text-gray-600 dark:text-gray-300">
                        {row.deadline ? (
                          <div className="flex flex-col items-start gap-1">
                            <span>
                              {note?.inWindow
                                ? dayjs(row.deadline).format('MMM D')
                                : formatDeadline(row.deadline, tab)}
                            </span>
                            {note && (
                              <span
                                className={`text-xs font-medium px-2 py-0.5 rounded-md ${NOTE_TONE[note.tone]}`}
                              >
                                {note.text}
                              </span>
                            )}
                          </div>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        {row.teamHref ? (
                          <Link
                            to={row.teamHref}
                            className="btn btn-sm btn-primary text-white! hover:text-white!"
                          >
                            Join a team
                          </Link>
                        ) : extendTarget || canRequestRegrade ? (
                          <span className="inline-flex items-center justify-end gap-3">
                            {extendTarget && (
                              <TokenExtensionPopover
                                target={extendTarget}
                                suggestedHours={row.suggestedExtensionHours}
                                tokensPerHour={row.tokensPerHour}
                                balance={balance}
                              />
                            )}
                            {canRequestRegrade && (
                              <Link
                                to={`/student/${classSlug}/regrade-requests/new`}
                                state={{
                                  assignment: { id: repo!.gitRepoAssignmentId, title: row.title },
                                }}
                                className="inline-flex items-center text-xs font-medium text-gray-700 dark:text-gray-200 px-3 py-1.5 rounded-full ring-1 ring-line bg-panel hover:bg-nav-hover transition-colors"
                              >
                                Request regrade/resubmit
                              </Link>
                            )}
                          </span>
                        ) : (
                          <Dash />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};

export default AssignmentsTabsCard;
