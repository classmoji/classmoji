import { useEffect, useRef, useState, type ReactNode } from 'react';
import dayjs from 'dayjs';
import { Link, useParams } from 'react-router';
import { motion, useReducedMotion } from 'framer-motion';
import { IconClipboardList, IconExternalLink } from '@tabler/icons-react';
import type { StudentCourseworkRow } from '@classmoji/services';
import Emoji from '~/components/ui/display/Emoji';
import { CenteredCell } from '~/components/ui/display/CenteredCell';
import QuizGradeEmoji, { CountedEmoji } from '~/components/features/quiz/QuizGradeEmoji';
import TokenExtensionPopover from '~/components/features/TokenExtensionPopover';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import {
  CourseworkStatusPill,
  opensLabel,
} from '~/components/features/assignments/CourseworkTags';
import type { CourseworkMaterial } from '~/components/features/assignments/CourseworkMaterials';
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

type TabKey = 'current' | 'scheduled' | 'draft' | 'completed' | 'all';

/** A coursework row with the published pages and decks linked to its assignment. */
/** A coursework row as the page receives it: no quiz percentage (`score`), only its emoji (E1). */
type CourseworkRow = Omit<StudentCourseworkRow, 'score'>;
export type AssignmentRow = CourseworkRow & {
  materials: CourseworkMaterial[];
  /**
   * Classroom-wide viewer only: whether THIS ASSIGNMENT's grades are
   * released, independent of any one student's repo (there isn't one).
   * Undefined keeps the student page's own per-repo reading; null means the
   * question doesn't apply yet (the assignment isn't published).
   */
  gradesReleasedState?: 'RELEASED' | 'HIDDEN' | null;
  /**
   * Classroom-wide viewer only: the repository this REPO assignment submits
   * through (for a Sync action, via `renderRowAction`). Undefined on the
   * student page, and for non-REPO rows.
   */
  repositoryId?: string | null;
};

interface AssignmentsTabsCardProps {
  rows: AssignmentRow[];
  balance: number;
  /** The tab shown first; Current unless said otherwise. */
  initialTab?: TabKey;
  /** Left-to-right tab order; the student page's own order unless said otherwise. */
  tabOrder?: TabKey[];
  /**
   * An assignment to show: its tab is opened and its row scrolled to and
   * marked. Where a notification's link lands (`?assignment=<id>`).
   */
  focusAssignmentId?: string | null;
  /**
   * The "Completed" tab's label and empty-state copy. A classroom-wide
   * viewer (no one student's "done") repurposes this tab for something else
   * `done` can still carry (e.g. past its deadline); the student page's
   * defaults are unchanged.
   */
  completedLabel?: string;
  completedEmptyCopy?: string;
  /**
   * The "Current" tab's label: "Current" (one student's own work still to
   * do) by default; the classroom-wide viewer reads "Open" (this
   * assignment's own lifecycle, not any one student's).
   */
  currentLabel?: string;
  /**
   * The Grade column's header: "Grade" (one student's own) by default; the
   * classroom-wide viewer reads "Grades" (this assignment's, released or not).
   */
  gradeColumnLabel?: string;
  /** The Graders column: shown unless a classroom-wide viewer turns it off. */
  showGraders?: boolean;
  /**
   * The trailing Actions column (Join a team / Extend / Request regrade):
   * all per-student actions, so a classroom-wide viewer turns it off rather
   * than show an unlabeled column of dashes, unless it supplies
   * `renderRowAction` instead.
   */
  showActions?: boolean;
  /**
   * Overrides the Actions column's per-row content (the student page's
   * default Join a team / Extend / Request regrade logic reads the row's own
   * student-only fields, which a classroom-wide viewer's rows don't carry).
   * Returning null leaves that row's cell empty.
   */
  renderRowAction?: (row: AssignmentRow) => ReactNode;
  /**
   * The classroom-wide viewer's Due column: no note chip ever sits under its
   * date (no one student's lateness to show here), so the column only ever
   * holds the one line of text — sized to its own longest case ("due
   * tomorrow, h:mm A") without wrapping, at the cost of taking a bit more of
   * Assignment's own (flexible) width. The student page's Due column keeps
   * its own width unless asked otherwise, since a note chip can sit under
   * its date instead.
   */
  narrowDue?: boolean;
}

const TAB_LABEL: Record<TabKey, string> = {
  current: 'Current',
  scheduled: 'Scheduled',
  draft: 'Draft',
  completed: 'Completed',
  all: 'All',
};

const DEFAULT_TAB_ORDER: TabKey[] = ['current', 'scheduled', 'completed', 'all'];

const emptyCopy: Record<TabKey, string> = {
  current: 'No current assignments. You’re all caught up.',
  scheduled: 'Nothing scheduled.',
  draft: 'Nothing in draft.',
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
  // A form is still a deliberate, in-place navigation to the one thing
  // clicked, not a popup to glance at — open it in the same tab, with no
  // "opens elsewhere" icon implying otherwise. Everything else that leaves
  // the app (the git host) keeps the new-tab treatment.
  if (row.externalSameTab) {
    return (
      <a href={row.href} rel="noreferrer" title={title} className={className}>
        {row.title}
      </a>
    );
  }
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
  tabOrder = DEFAULT_TAB_ORDER,
  focusAssignmentId = null,
  completedLabel = 'Completed',
  completedEmptyCopy = 'Nothing completed yet.',
  currentLabel = 'Current',
  gradeColumnLabel = 'Grade',
  showGraders = true,
  showActions = true,
  renderRowAction,
  narrowDue = false,
}: AssignmentsTabsCardProps) => {
  const reducedMotion = useReducedMotion();
  const { class: classSlug } = useParams();

  // A scheduled row (published, opening later) has its own tab, and so does
  // a draft one (not published at all, classroom-wide viewer only): neither
  // is live yet, from a classroom-wide viewer's read of "what's not out to
  // students". Any other untracked row (a PUBLIC form, open or closed) is
  // neither still to do nor done for this student: it is listed under All
  // only.
  const tabOf = (row: CourseworkRow): Exclude<TabKey, 'all'> | null =>
    row.status === 'DRAFT'
      ? 'draft'
      : row.status === 'SCHEDULED'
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
    draft: rows.filter(r => tabOf(r) === 'draft').length,
    completed: rows.filter(r => tabOf(r) === 'completed').length,
    all: rows.length,
  };
  const tabs = tabOrder
    .filter(key => key !== 'scheduled' || counts.scheduled > 0)
    .filter(key => key !== 'draft' || counts.draft > 0)
    .map(key => ({
      key,
      label:
        key === 'completed' ? completedLabel : key === 'current' ? currentLabel : TAB_LABEL[key],
    }));
  const copy = { ...emptyCopy, completed: completedEmptyCopy };

  // The "All" tab groups rows by lifecycle, in the same order as the other
  // tabs read left to right: Draft first, then Scheduled, then Current, then
  // Completed. An untracked row (no tab of its own, e.g. a PUBLIC form) falls
  // in with Current.
  const groupRank = (row: CourseworkRow): number => {
    const bucket = tabOf(row);
    if (bucket === 'draft') return 0;
    if (bucket === 'scheduled') return 1;
    if (bucket === 'completed') return 3;
    return 2;
  };

  // Newest to oldest, in every tab: the row's own due date (its Due column),
  // or when it has none yet (a scheduled row before one is set), when it
  // opens. A row with neither sinks to the end rather than sorting first.
  const sortDate = (row: CourseworkRow): number => {
    const value = row.deadline ?? row.opensAt ?? null;
    return value ? new Date(value).getTime() : -Infinity;
  };

  // A PREPARING row (owed, but the student's repo/team isn't ready yet) has
  // nothing to act on; sink it below rows the student can actually open,
  // rather than let it sit above real work just because of module order.
  const filtered = (active === 'all' ? rows : rows.filter(r => tabOf(r) === active))
    .slice()
    .sort((a, b) => {
      if (active === 'all') {
        const groupDiff = groupRank(a) - groupRank(b);
        if (groupDiff !== 0) return groupDiff;
      }
      const prepDiff = Number(a.status === 'PREPARING') - Number(b.status === 'PREPARING');
      if (prepDiff !== 0) return prepDiff;
      return sortDate(b) - sortDate(a);
    });

  return (
    <div className="h-full flex flex-col">
      <div
        data-tour="assignments-tabs"
        role="tablist"
        aria-label="Filter assignments"
        className="flex gap-1 p-1 mb-3 rounded-lg bg-stone-100 dark:bg-neutral-800 w-fit"
      >
        {tabs.map(({ key, label }) => {
          const isActive = key === active;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setActive(key)}
              className={`h-7 px-2.5 rounded-md text-xs font-medium transition-colors inline-flex items-center gap-1.5 ${
                isActive
                  ? 'bg-white dark:bg-neutral-900 text-ink-1 ring-1 ring-line'
                  : 'text-ink-2 hover:text-ink-1'
              }`}
            >
              {label}
              <span className={`tabular-nums ${isActive ? 'text-ink-3' : 'text-ink-4'}`}>
                {counts[key]}
              </span>
            </button>
          );
        })}
      </div>

      <section className="flex-1 rounded-2xl bg-panel ring-1 ring-line min-h-[calc(100vh-22rem)] flex flex-col">
        {filtered.length === 0 ? (
          <div className="flex-1 flex items-center justify-center py-16 text-sm text-ink-3">
            {copy[active]}
          </div>
        ) : (
          <div className="overflow-x-auto">
            {/*
              Fixed layout + an explicit width on every column but
              Assignment: that one column absorbs whatever is left, so
              widths stay put when a tab change swaps which rows (and so
              which content) are in the table — auto layout re-measures
              every visible row's content and visibly resizes columns on
              every tab switch otherwise.
            */}
            <table className="w-full text-sm [table-layout:fixed]">
              <thead className="text-xs font-semibold tracking-[0.08em] uppercase text-ink-3">
                <tr className="border-b border-line">
                  <th className="text-left px-4 py-3 font-semibold">Assignment</th>
                  <th className="text-left px-4 py-3 font-semibold w-48">Status</th>
                  <th className="text-left px-4 py-3 font-semibold hidden lg:table-cell w-24">
                    {gradeColumnLabel}
                  </th>
                  {showGraders && (
                    <th className="text-left px-4 py-3 font-semibold hidden lg:table-cell w-28">
                      Graders
                    </th>
                  )}
                  <th
                    className={`text-left px-4 py-3 font-semibold hidden sm:table-cell ${narrowDue ? 'w-48' : 'w-44'}`}
                  >
                    Due
                  </th>
                  {showActions && <th className="pl-4 pr-6 py-3 w-24" aria-label="Actions" />}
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
                  // REPO: the module name (and Extra credit) only — the repo
                  // name, commit count and Individual/Group used to repeat
                  // here too, all of it already on the row (and, once a repo
                  // exists, on the instructions screen this title opens).
                  // Attempts is quiz-only regardless (attemptsLine(row) is
                  // null for a REPO row), so this only drops the repo block.
                  const meta = [
                    row.module.title,
                    row.isExtraCredit ? 'Extra credit' : null,
                    row.type === 'REPO' ? null : attemptsLine(row),
                  ].filter(Boolean);

                  return (
                    <tr
                      key={row.assignmentId}
                      ref={isFocused ? focusedRow : undefined}
                      className={`border-b last:border-b-0 border-stone-100 dark:border-neutral-800/70 hover:bg-stone-50/70 dark:hover:bg-neutral-800/40 transition-colors align-middle ${
                        isFocused ? 'bg-indigo-50/70 dark:bg-indigo-500/10' : ''
                      }`}
                    >
                      <td className="px-4 py-1.5 align-middle">
                        <CenteredCell
                          main={
                            <div className="flex items-center gap-3 min-w-0">
                              {(() => {
                                const TypeIcon =
                                  ASSIGNMENT_TYPE_META[row.type]?.icon ?? IconClipboardList;
                                return <TypeIcon size={18} className="text-gray-400 shrink-0" />;
                              })()}
                              <TitleLink row={row} />
                            </div>
                          }
                          extra={
                            // Indented past the icon (its width + the gap-3
                            // beside it) so the caption lines up under the
                            // title text, not the icon.
                            <div className="flex items-start gap-3 min-w-0">
                              <span aria-hidden="true" className="w-[18px] shrink-0" />
                              <span className="text-xs text-ink-3 min-w-0">{meta.join(' · ')}</span>
                            </div>
                          }
                        />
                      </td>
                      <td className="px-4 py-1.5">
                        {row.status === null ? (
                          <Dash />
                        ) : (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {row.status === 'SUBMITTED' ? (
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
                      <td className="px-4 py-1.5 hidden lg:table-cell">
                        {row.gradesReleasedState !== undefined ? (
                          // Classroom-wide viewer: whether this assignment's
                          // grades are released, not any one student's.
                          row.gradesReleasedState === null ? (
                            <Dash />
                          ) : (
                            <span
                              className={`inline-flex items-center text-xs font-semibold px-2 py-0.5 rounded-full ${
                                row.gradesReleasedState === 'RELEASED'
                                  ? 'bg-[#619462]/15 text-[#3f6a40] dark:bg-[#619462]/20 dark:text-[#9BC39C]'
                                  : 'bg-stone-500/15 text-stone-600 dark:bg-stone-400/15 dark:text-stone-300'
                              }`}
                            >
                              {row.gradesReleasedState === 'RELEASED' ? 'Released' : 'Hidden'}
                            </span>
                          )
                        ) : repo ? (
                          <div className="flex items-center gap-1">
                            {repo.gradesReleased && repo.grades.length > 0 ? (
                              // A released grade shows whether or not the
                              // student has submitted: staff can grade an open
                              // assignment (a zero, an extension), and hiding
                              // it read as "no grade".
                              <div className="flex items-center gap-1">
                                {repo.grades.slice(0, 4).map((g, idx) => (
                                  <Emoji key={g.id ?? idx} emoji={g.emoji} fontSize={18} />
                                ))}
                              </div>
                            ) : row.done ? (
                              <span className="text-xs text-ink-3">Pending</span>
                            ) : (
                              <Dash />
                            )}
                            {/* Built by studentFeedbackView: null until grades
                                are released; not gated on an emoji grade
                                existing — feedback can be released alone.
                                Icon only: the grader and date are in the
                                popup, not repeated in the cell. */}
                            {repo.feedback && (
                              <StudentFeedbackLine
                                feedback={repo.feedback}
                                title={row.title}
                                compact
                              />
                            )}
                          </div>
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
                      {showGraders && (
                        <td className="px-4 py-1.5 hidden lg:table-cell text-gray-600 dark:text-gray-300">
                          {repo?.gradersSummary ? (
                            <span className="block truncate max-w-[10rem]">
                              {repo.gradersSummary}
                            </span>
                          ) : (
                            <Dash />
                          )}
                        </td>
                      )}
                      <td className="px-4 py-1.5 hidden sm:table-cell text-gray-600 dark:text-gray-300">
                        {row.deadline ? (
                          <div className="flex flex-col items-start gap-1">
                            <span>
                              {note?.inWindow
                                ? dayjs(row.deadline).format('ddd MMM D, h:mm A')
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
                      {showActions && (
                        <td className="pl-4 pr-6 py-1.5 text-right">
                          {renderRowAction ? (
                            renderRowAction(row)
                          ) : row.teamHref ? (
                              <Link
                                to={row.teamHref}
                                className="btn btn-sm btn-primary text-white! hover:text-white!"
                              >
                                Join a team
                              </Link>
                            ) : extendTarget || canRequestRegrade ? (
                              // Column, not row: at this column's width "Request
                              // regrade/resubmit" alone needs every line it can
                              // get (and more, with Extend beside it), so each
                              // control gets its own line rather than fighting
                              // the other for horizontal room.
                              <span className="flex flex-col items-end gap-2">
                                {extendTarget && (
                                  <TokenExtensionPopover
                                    target={extendTarget}
                                    suggestedHours={row.suggestedExtensionHours}
                                    tokensPerHour={row.tokensPerHour}
                                    balance={balance}
                                  />
                                )}
                                {canRequestRegrade && (
                                  // A plain link, not a pill: a pill's rounded
                                  // ends read fine on one line but look broken
                                  // wrapped to two or three at this width.
                                  <Link
                                    to={`/student/${classSlug}/regrade-requests/new`}
                                    state={{
                                      assignment: {
                                        id: repo!.gitRepoAssignmentId,
                                        title: row.title,
                                      },
                                    }}
                                    className="block w-full text-right text-xs font-medium text-ink-1! hover:text-ink-0! hover:underline underline-offset-2 break-words"
                                  >
                                    Regrade/
                                    <wbr />
                                    resubmit
                                  </Link>
                                )}
                              </span>
                            ) : null /* No header names this column: nothing to do reads as
                                       blank, not a dash that implies a value is missing. */
                          }
                        </td>
                      )}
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
