/* eslint-disable jsx-a11y/no-redundant-roles, jsx-a11y/no-interactive-element-to-noninteractive-role --
   the table's own roles, said outright: stacked (`cm-stacked-rows`), none of it
   is laid out as a table, and browsers then stop reading it as one. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import dayjs from 'dayjs';
import { Link, useNavigate, useParams } from 'react-router';
import { motion, useReducedMotion } from 'framer-motion';
import { IconClipboardList, IconExternalLink, IconRotate } from '@tabler/icons-react';
import type { StudentCourseworkRow } from '@classmoji/services';
import { Panel, Pill } from '@classmoji/ui-components';
import Emoji from '~/components/ui/display/Emoji';
import { CenteredCell } from '~/components/ui/display/CenteredCell';
import SegmentedControl from '~/components/ui/SegmentedControl';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';
import RowActionButton from '~/components/ui/buttons/RowActionButton';
import QuizGradeEmoji, { CountedEmoji } from '~/components/features/quiz/QuizGradeEmoji';
import TokenExtensionPopover from '~/components/features/TokenExtensionPopover';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import {
  CourseworkStatusPill,
  courseworkStatus,
} from '~/components/features/assignments/CourseworkTags';
import { StudentFeedbackLine } from '~/components/features/assignments/SubmissionFeedback';
import { POP_SPRING } from '~/utils/motion';
import { formatDeadline } from './formatDeadline';
import { useGitWeb } from '~/hooks/useGitWeb';
import { extensionNote } from './extensionNote';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';
import { proportionalColumnWidths } from '~/utils/proportionalColumns';

const NOTE_HUE = { info: 'indigo', good: 'mint' } as const;

type AssignmentColumnKey = 'assignment' | 'type' | 'status' | 'grade' | 'graders' | 'due' | 'actions';

/**
 * Each column's rough weight, as `proportionalColumnWidths` turns into plain
 * percentages — so every column grows and shrinks together with the table's
 * own width (a wide window no longer just hands all the extra room to
 * Assignment while the rest sit pinned at one pixel width, leaving a long
 * empty gap down the middle). Not the full `useProportionalTable` hook: no
 * sticky first column, no floor-width horizontal scroll — this table's
 * narrow-width handling is still the `hidden lg:/sm:table-cell` breakpoints
 * below plus, on the student page, `cm-stacked-rows`.
 */
const ASSIGNMENT_COLUMN_WEIGHTS: Record<AssignmentColumnKey, number> = {
  assignment: 2.3,
  type: 1.6,
  status: 1.1,
  grade: 1.0,
  graders: 1,
  due: 1.7,
  actions: 1.5,
};

/** The Current / Completed split: a done row is submitted, completed or closed. */
export type AssignmentStatus = 'current' | 'completed';

type TabKey = 'current' | 'scheduled' | 'draft' | 'completed' | 'all';

/** A coursework row as the page receives it: no quiz percentage (`score`), only its emoji (E1). */
type CourseworkRow = Omit<StudentCourseworkRow, 'score'>;
export type AssignmentRow = CourseworkRow & {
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
  /**
   * A REPO row for a learner with no Github or Gitlab account: no link, no
   * repository step, only `NEEDS_GIT_ACCOUNT_MESSAGE` (`withRepoAccess`).
   */
  needsGitAccount?: boolean;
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
  /**
   * The student page's: under about 1000px of the table's own width, each row
   * stacks (its title on a line of its own) rather than squeezing the title.
   */
  stacksWhenNarrow?: boolean;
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

const Dash = () => <span className="text-ink-3">—</span>;

/** "Individual" or "Group · self-formed" / "Group · instructor teams", as the Repositories table shows it. */
const repositoryTypeLabel = (row: AssignmentRow) => {
  if (!row.repositoryType) return null;
  if (row.repositoryType !== 'GROUP') return 'Individual';
  return `Group · ${row.teamFormationMode === 'SELF_FORMED' ? 'self-formed' : 'instructor teams'}`;
};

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
      <IconExternalLink size={13} className="shrink-0 text-ink-3" />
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
  stacksWhenNarrow = false,
}: AssignmentsTabsCardProps) => {
  const reducedMotion = useReducedMotion();
  const { class: classSlug } = useParams();
  const navigate = useNavigate();

  // Only the columns this render actually shows get a share — Graders and
  // Actions are each conditional, and a column left out here (rather than
  // merely given a weight of 0) doesn't skew the rest (proportionalColumnWidths).
  const columnWidths = proportionalColumnWidths({
    assignment: ASSIGNMENT_COLUMN_WEIGHTS.assignment,
    type: ASSIGNMENT_COLUMN_WEIGHTS.type,
    status: ASSIGNMENT_COLUMN_WEIGHTS.status,
    grade: ASSIGNMENT_COLUMN_WEIGHTS.grade,
    ...(showGraders && { graders: ASSIGNMENT_COLUMN_WEIGHTS.graders }),
    // narrowDue's longest case ("due tomorrow, h:mm A") needs a bit more
    // room than the student page's own Due column ever has to fit.
    due: narrowDue ? ASSIGNMENT_COLUMN_WEIGHTS.due + 0.2 : ASSIGNMENT_COLUMN_WEIGHTS.due,
    ...(showActions && { actions: ASSIGNMENT_COLUMN_WEIGHTS.actions }),
  });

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
      <SegmentedControl
        items={tabs.map(({ key, label }) => ({ key, label, count: counts[key] }))}
        activeKey={active}
        onChange={setActive}
        ariaLabel="Filter assignments"
        className="mb-3 w-fit"
      />

      <Panel as="section" className="flex-1 min-h-[calc(100vh-22rem)] flex flex-col">
        {filtered.length === 0 ? (
          <div className="flex-1 flex items-center justify-center py-16 text-sm text-ink-3">
            {copy[active]}
          </div>
        ) : (
          // The student's page: its fixed columns leave the title no room in a
          // narrow one (a small window, or an LMS frame, whose own width
          // decides), so there each assignment reads as a title line with the
          // rest under it (`cm-stacked-rows`, in global.css).
          <div className={`overflow-x-auto ${stacksWhenNarrow ? 'cm-stacked-rows' : ''}`}>
            {/*
              Fixed layout + a percentage width on every column (`columnWidths`,
              from ASSIGNMENT_COLUMN_WEIGHTS): the whole row scales together as
              the table's own width changes, rather than Assignment alone
              absorbing every bit of extra room while the rest stay pinned at
              one pixel width. Widths still stay put when a tab change swaps
              which rows (and so which content) are in the table — auto layout
              re-measures every visible row's content and visibly resizes
              columns on every tab switch otherwise.
            */}
            <table role="table" className="w-full text-sm [table-layout:fixed]">
              <thead
                role="rowgroup"
                className="text-xs font-semibold tracking-[0.08em] uppercase text-ink-3"
              >
                <tr role="row" className="border-b border-line">
                  <th
                    role="columnheader"
                    className="text-left px-4 py-3 font-semibold"
                    style={{ width: columnWidths.assignment }}
                  >
                    Assignment
                  </th>
                  <th
                    role="columnheader"
                    className="text-left px-4 py-3 font-semibold hidden lg:table-cell"
                    style={{ width: columnWidths.type }}
                  >
                    Type
                  </th>
                  <th
                    role="columnheader"
                    className="text-left px-4 py-3 font-semibold"
                    style={{ width: columnWidths.status }}
                  >
                    Status
                  </th>
                  <th
                    role="columnheader"
                    className="text-left px-4 py-3 font-semibold hidden lg:table-cell"
                    style={{ width: columnWidths.grade }}
                  >
                    {gradeColumnLabel}
                  </th>
                  {showGraders && (
                    <th
                      role="columnheader"
                      className="text-left px-4 py-3 font-semibold hidden lg:table-cell"
                      style={{ width: columnWidths.graders }}
                    >
                      Graders
                    </th>
                  )}
                  <th
                    role="columnheader"
                    className="text-left px-4 py-3 font-semibold hidden sm:table-cell"
                    style={{ width: columnWidths.due }}
                  >
                    Due
                  </th>
                  {showActions && (
                    <th
                      role="columnheader"
                      className="text-left pl-4 pr-6 py-3 font-semibold"
                      style={{ width: columnWidths.actions }}
                    >
                      Actions
                    </th>
                  )}
                </tr>
              </thead>
              <tbody role="rowgroup">
                {filtered.map(row => {
                  // Only a row still to do counts down to (or past) its date.
                  // One that has not opened, or is not in the student's repo
                  // yet, shows the plain date: nothing is overdue on it.
                  const unopened = row.status === 'SCHEDULED' || row.status === 'PREPARING';
                  const tab: AssignmentStatus =
                    !unopened && tabOf(row) === 'current' ? 'current' : 'completed';
                  const status = courseworkStatus(row);
                  const isFocused = row.assignmentId === focusAssignmentId;
                  const repo = row.repo;
                  // The grade cell holds more than a dash.
                  const hasGrade = repo
                    ? row.done ||
                      repo.feedback !== null ||
                      (repo.gradesReleased && repo.grades.length > 0)
                    : Boolean(row.scoreEmoji);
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
                  const dueText = !row.deadline
                    ? ''
                    : note?.inWindow
                      ? dayjs(row.deadline).format('ddd MMM D, h:mm A')
                      : formatDeadline(row.deadline, tab);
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
                      role="row"
                      ref={isFocused ? focusedRow : undefined}
                      className={`border-b last:border-b-0 border-line row-hover align-middle ${
                        isFocused ? 'bg-indigo-50/70 dark:bg-indigo-500/10' : ''
                      }`}
                    >
                      <td role="cell" className="px-4 py-3 align-middle">
                        <CenteredCell
                          main={
                            <div className="flex items-center gap-3 min-w-0">
                              {(() => {
                                const TypeIcon =
                                  ASSIGNMENT_TYPE_META[row.type]?.icon ?? IconClipboardList;
                                return <TypeIcon size={18} className="text-ink-3 shrink-0" />;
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
                      <td
                        role="cell"
                        className="px-4 py-3 hidden lg:table-cell text-ink-2"
                        data-stacked-label="Type"
                        data-stacked-empty={repositoryTypeLabel(row) ? undefined : ''}
                      >
                        {repositoryTypeLabel(row) ?? <Dash />}
                      </td>
                      <td role="cell" className="px-4 py-3">
                        {row.needsGitAccount ? (
                          <span
                            className="text-xs text-ink-2"
                            data-testid="assignment-needs-git-account"
                          >
                            {NEEDS_GIT_ACCOUNT_MESSAGE}
                          </span>
                        ) : status === null ? (
                          <Dash />
                        ) : (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {status.status === 'SUBMITTED' ? (
                              <motion.span
                                initial={reducedMotion ? false : { scale: 0.6, opacity: 0 }}
                                animate={{ scale: 1, opacity: 1 }}
                                transition={POP_SPRING}
                                className="inline-flex"
                              >
                                <CourseworkStatusPill {...status} />
                              </motion.span>
                            ) : (
                              <CourseworkStatusPill {...status} />
                            )}
                            {isLate && <Pill hue="amber">{row.numLateHours}h late</Pill>}
                            {row.missing && <Pill hue="rose">Missing</Pill>}
                          </div>
                        )}
                      </td>
                      <td
                        role="cell"
                        className="px-4 py-3 hidden lg:table-cell"
                        data-stacked-label={gradeColumnLabel}
                        data-stacked-empty={hasGrade ? undefined : ''}
                      >
                        {row.gradesReleasedState !== undefined ? (
                          // Classroom-wide viewer: whether this assignment's
                          // grades are released, not any one student's.
                          row.gradesReleasedState === null ? (
                            <Dash />
                          ) : (
                            <Pill hue={row.gradesReleasedState === 'RELEASED' ? 'mint' : 'neutral'}>
                              {row.gradesReleasedState === 'RELEASED' ? 'Released' : 'Hidden'}
                            </Pill>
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
                        <td
                          role="cell"
                          className="px-4 py-3 hidden lg:table-cell text-ink-2"
                          data-stacked-label="Graders"
                          data-stacked-empty={repo?.gradersSummary ? undefined : ''}
                        >
                          {repo?.gradersSummary ? (
                            <span className="block truncate max-w-[10rem]">
                              {repo.gradersSummary}
                            </span>
                          ) : (
                            <Dash />
                          )}
                        </td>
                      )}
                      <td
                        role="cell"
                        className="px-4 py-3 hidden sm:table-cell text-ink-2"
                        data-stacked-empty={row.deadline ? undefined : ''}
                      >
                        {row.deadline ? (
                          <div className="cm-stacked-due flex flex-col items-start gap-1">
                            <span>
                              {!/due/i.test(dueText) && (
                                // Under the column's own header there is no need to say it.
                                <span className="cm-stacked-only">Due </span>
                              )}
                              {dueText}
                            </span>
                            {note && <Pill hue={NOTE_HUE[note.tone]}>{note.text}</Pill>}
                          </div>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      {showActions && (
                        <td role="cell" className="pl-4 pr-6 py-3 cm-stacked-actions">
                          {
                            renderRowAction ? (
                              renderRowAction(row)
                            ) : row.teamHref ? (
                              <Link
                                to={row.teamHref}
                                className="btn btn-sm btn-primary text-white! hover:text-white!"
                              >
                                Join a team
                              </Link>
                            ) : extendTarget || canRequestRegrade ? (
                              // Column, not row: at this column's width the two
                              // controls still read better each on their own
                              // line than fighting each other for horizontal
                              // room.
                              <span className="flex flex-col items-start gap-2">
                                {extendTarget && (
                                  <TokenExtensionPopover
                                    target={extendTarget}
                                    suggestedHours={row.suggestedExtensionHours}
                                    tokensPerHour={row.tokensPerHour}
                                    balance={balance}
                                  />
                                )}
                                {canRequestRegrade && (
                                  <TableActionButtons>
                                    <RowActionButton
                                      icon={IconRotate}
                                      label="Request regrade"
                                      onClick={() =>
                                        navigate(`/student/${classSlug}/regrade-requests/new`, {
                                          state: {
                                            assignment: {
                                              id: repo!.gitRepoAssignmentId,
                                              title: row.title,
                                            },
                                          },
                                        })
                                      }
                                    />
                                  </TableActionButtons>
                                )}
                              </span>
                            ) : null /* The Actions header always shows; nothing to do
                                       for this row reads as blank, not a dash that
                                       implies a value is missing. */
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
      </Panel>
    </div>
  );
};

export default AssignmentsTabsCard;
