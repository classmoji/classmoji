import { Checkbox, Popover, Table, Tooltip } from 'antd';
import { useGitWeb } from '~/hooks/useGitWeb';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { useMemo } from 'react';
import { IconAlertTriangle, IconBrandGithub, IconUserCircle } from '@tabler/icons-react';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import RepoProjectLink from '~/components/features/repositories/RepoProjectLink';
import {
  UserThumbnailView,
  TeamThumbnailView,
  EmojiGrader,
  TableActionButtons,
  TextLink,
} from '~/components';
import { CenteredCell } from '~/components/ui/display/CenteredCell';
import GradeBadges from '~/components/features/grading/GradeBadges';
import { CourseworkStatusPill } from '~/components/features/assignments/CourseworkTags';
import { CountedEmoji, LateChip, LateWaivedChip } from '~/components/features/quiz/QuizGradeEmoji';
import { LateShieldButton } from '~/components/ui/buttons/LateOverrideButton';
import {
  IssueFeedbackIcon,
  SubmissionFeedbackButton,
} from '~/components/features/assignments/SubmissionFeedback';
import type { StaffFeedbackView } from '~/utils/submissionFeedback';
import { applyLatePenalty, calculateNumericGrade, gradeToEmoji } from '@classmoji/utils';
import { ActionTypes } from '~/constants';
import { CommitCount } from '~/components/features/analytics';
import { Avatar, useCallout } from '@classmoji/ui-components';
import { useGlobalFetcher, useProportionalTable } from '~/hooks';
import { pickActiveColumns } from '~/utils/proportionalColumns';
import useStore from '~/store';
import ImportedBadge from '~/components/features/repositories/ImportedBadge';
import ContributionsCell, {
  type ContributorNames,
} from '~/components/features/repositories/ContributionsCell';
import type { RepoContributions } from '@classmoji/utils/repo-contributions';
import AutogradingResultPill from '~/components/features/AutogradingResultPill';
import { type AutogradingResultData } from '~/components/features/AutogradingResultCard';
import type { RegradeSummary } from '@classmoji/services';

interface AssignmentGrade {
  emoji: string;
  [key: string]: unknown;
}

interface AssignmentGraderRef {
  grader: { id: string; login: string | null; name: string | null; [key: string]: unknown };
  [key: string]: unknown;
}

/** An assignment that submits through this repository. */
export interface SubmissionsAssignment {
  id: string;
  title: string;
  submission_mode?: 'ISSUE' | 'REPO' | string;
  feedback_place?: string | null;
  grader_deadline?: string | Date | null;
}

interface RepoAssignmentEntry {
  id: string;
  assignment_id: string;
  provider_issue_number: number | null;
  status?: string;
  closed_at?: string | Date | null;
  num_late_hours?: number;
  extension_hours?: number;
  is_late?: boolean;
  is_late_override?: boolean;
  grades?: AssignmentGrade[];
  graders?: AssignmentGraderRef[];
  /**
   * This assignment's in-app feedback on the row's submission, where
   * feedback goes In Classmoji (null otherwise, and without a submission).
   */
  staff_feedback?: StaffFeedbackView | null;
  /** The submission's latest regrade request, open or already resolved, if any. */
  regrade?: RegradeSummary | null;
  analytics_snapshot?: {
    last_commit_at?: string | Date | null;
    total_commits?: number | null;
    commits?: unknown;
  } | null;
  repository?: { name: string; [key: string]: unknown } | null;
  assignment: { weight: number; submission_mode?: string; [key: string]: unknown };
  studentId?: string | null;
  teamId?: string | null;
  [key: string]: unknown;
}

export interface SubmissionsRepo {
  id: string;
  name: string;
  /** When the provider last reported a push, independent of any assignment. */
  last_push_at?: string | Date | null;
  student_id: string | null;
  team_id: string | null;
  student?: {
    avatar_url?: string | null;
    name?: string | null;
    login?: string | null;
    slug?: string | null;
    [key: string]: unknown;
  } | null;
  team?: { avatar_url?: string | null; name: string; slug: string; [key: string]: unknown } | null;
  assignments?: RepoAssignmentEntry[];
  project_number?: number | null;
  metadata?: unknown;
  autograding_result?: AutogradingResultData | null;
  /** Team repos: the last contributions calculation (read through readRepoContributions). */
  contribution_stats?: RepoContributions | null;
  contributions_calculated_at?: string | Date | null;
  contributions_error?: string | null;
  [key: string]: unknown;
}

interface Assistant {
  id: string;
  login: string | null;
  name: string | null;
  [key: string]: unknown;
}

/** Every FIXED (not per-assignment) column's rough weight — bigger content
 * need, bigger share. Repo gets the biggest (its name can run long, plus a
 * project link); see `proportionalColumnWidths`. Always defined here
 * whatever this render's repo type or assignment mix shows — the
 * component's own `activeColumnKeys` picks which of these actually apply. */
const FIXED_COLUMN_WEIGHTS: Record<string, number> = {
  member: 1.8,
  repo: 2.0,
  // 1.4, not 1.25: its min below had to grow to fit its own real content, and
  // without a matching weight bump its min/weight ratio would overtake the
  // per-assignment Grade column's as the table's binding (floor-setting)
  // column, ballooning the floor just to fit one date. At 1.4, lastPush
  // (165/1.4 ≈ 118) still binds behind Grade (130/1.07 ≈ 121.5, below), so
  // the floor is unchanged; confirmed live.
  lastPush: 1.4,
  // 0.85, not 0.7: its min had to grow for the header text (below), and
  // without a matching weight bump its min/weight ratio would overtake the
  // per-assignment Grade column's as the table's binding (floor-setting)
  // column — ballooning the whole table's floor width just to fit the word
  // "Commits". At 0.85 Grade (130/1.07 ≈ 121.5, below) still binds ahead of
  // Commits (100/0.85 ≈ 118), so the floor is unchanged; confirmed live.
  commits: 0.85,
  autograding: 1.0,
  contributions: 1.6,
  imported: 0.9,
};
const FIXED_COLUMN_MINS: Record<string, number> = {
  member: 160,
  repo: 180,
  // 165, not 150: "Tue Dec 16, 4:30 PM" (the longest real value) measures
  // ~129px at this column's font, plus its cell's 16px/side padding —
  // ~161px, not the ~139px the old min assumed (it didn't account for this
  // table's wider padding); measured live, not a guess.
  lastPush: 165,
  // 100, not 80: the header word "Commits" itself (62.75px at header
  // weight, measured live) plus the cell's 16px/side padding wraps onto two
  // lines below that.
  commits: 100,
  // 120, not 100: the header word "Autograding" itself (85px at header
  // weight, measured live, longer than "Commits") plus the cell's 16px/side
  // padding needs ~117px to stay on one line — 100 already risked wrapping
  // it at the table's floor, before any cell ever got this wide.
  autograding: 120,
  contributions: 220,
  imported: 100,
};
/** One assignment's own Submission/Graders/Grade trio — the same three
 * weights/mins for every assignment this repository has, keyed per
 * assignment id (`s-<id>`, `g-<id>`, `gr-<id>`) when building this render's
 * full weights object, since the number of assignments varies per repo.
 * Grade's real content (a couple of grade emoji plus the feedback icon) is
 * the narrowest of the three, not the widest its old min implied — shifted
 * width from Grade to Submission and Graders, whose own real content (a
 * status pill; an avatar and a grader's name) was sitting flush against the
 * next column with almost no breathing room. */
const TRIO_WEIGHTS = { submission: 1.23, graders: 1.43, grade: 1.07 };
const TRIO_MINS = { submission: 135, graders: 165, grade: 130 };
const ACTIONS_WEIGHT = 1.3;
const ACTIONS_MIN = 140;

interface SubmissionsTableProps {
  repositoryType: string;
  assignments: SubmissionsAssignment[];
  repos: SubmissionsRepo[];
  assistants: Assistant[];
  emojiMappings: Record<string, unknown>;
  /** Points docked per hour late, for the counted-grade gap shown beside a late grade. */
  latePenaltyPointsPerHour: number;
  org: string;
  /** Classmoji names of the contributors the team repos' stats matched, by user id. */
  contributors?: ContributorNames;
  /**
   * False for an ASSISTANT. Deleting here destroys the GitHub repository and
   * every submission recorded against it, so it stays with the classroom's
   * owners. View is untouched.
   */
  canEdit?: boolean;
  /**
   * Whether the viewer may write feedback here (the classroom takes changes,
   * and they are not viewing as someone). Otherwise a text is shown read-only.
   */
  canWriteFeedback?: boolean;
}

/**
 * The repository's student (or team) copies, one row each, with one column
 * group per assignment that submits through it: Submission, Graders, Grade.
 * A push-mode professor with one assignment reads it as a roster; an
 * issue-mode professor with five reads the same table five groups wide.
 */
const SubmissionsTable = ({
  repositoryType,
  assignments,
  repos,
  assistants,
  emojiMappings,
  latePenaltyPointsPerHour,
  org,
  contributors = {},
  canEdit = true,
  canWriteFeedback = false,
}: SubmissionsTableProps) => {
  const web = useGitWeb();
  const { classroom } = useStore();
  // Repo-only: a push IS the submission, so nothing here is about issues and
  // autograding (which runs off an issue workflow) has nothing to report.
  const isPushOnly = assignments.length > 0 && assignments.every(a => a.submission_mode === 'REPO');
  // With no assignment on this repository there are no submission rows, and
  // both autograding results and analytics snapshots hang off those — so these
  // columns could never fill in, however much students push.
  const hasAssignments = assignments.length > 0;
  const { fetcher, notify } = useGlobalFetcher();
  const callout = useCallout();

  const isIndividual = repositoryType === 'INDIVIDUAL';
  // Only surface the "Imported" column when at least one repo carries imported data.
  const anyImported = repos.some(r => r.metadata != null && typeof r.metadata === 'object');

  const rowFor = (repo: SubmissionsRepo, assignmentId: string) =>
    repo.assignments?.find(a => a.assignment_id === assignmentId);

  // The newest commit any submission row of this repo has seen. Until the
  // commit stats have been fetched, a push-mode row's submission time is the
  // push the webhook recorded, so it stands in. The repo's own `last_push_at`
  // is the fallback that works even with no assignments on it at all.
  const lastPush = (repo: SubmissionsRepo) => {
    let latest: number | null = repo.last_push_at ? new Date(repo.last_push_at).getTime() : null;
    for (const ra of repo.assignments ?? []) {
      const candidates = [
        ra.analytics_snapshot?.last_commit_at,
        ra.assignment?.submission_mode === 'REPO' ? ra.closed_at : null,
      ];
      for (const at of candidates) {
        if (!at) continue;
        const t = new Date(at).getTime();
        if (latest === null || t > latest) latest = t;
      }
    }
    return latest === null ? null : new Date(latest);
  };

  const graderHandler = (
    graderLogin: string,
    assignmentId: string,
    record: SubmissionsRepo,
    action: 'ADD' | 'REMOVE'
  ) => {
    const repoAssignment = rowFor(record, assignmentId);
    if (!repoAssignment) return;

    // Resolve the grader's id without assuming the pool holds them. On a REMOVAL
    // the authority is the assignment's own grader list: someone already
    // assigned may no longer be selectable (their grader flag was cleared since,
    // or they were assigned in bulk). On an ADD it is the pool the options came
    // from. Both actions need the id — it keys the membership row they write.
    const graderId =
      repoAssignment.graders?.find(g => g.grader.login === graderLogin)?.grader.id ??
      assistants.find(a => a.login === graderLogin)?.id;
    if (!graderId) {
      callout.show({ variant: 'error', title: `Could not resolve the grader ${graderLogin}` });
      return;
    }

    const isAddingGrader = action === 'ADD';
    notify(
      isAddingGrader ? ActionTypes.ADD_GRADER : ActionTypes.REMOVE_GRADER,
      isAddingGrader ? 'Adding grader...' : 'Removing grader...'
    );
    fetcher!.submit(
      {
        repoName: record.name,
        githubIssueNumber: repoAssignment.provider_issue_number,
        repoAssignmentId: repoAssignment.id,
        graderId,
        graderLogin,
      },
      {
        method: isAddingGrader ? 'post' : 'delete',
        action: isAddingGrader ? '?/addGrader' : '?/removeGrader',
        encType: 'application/json',
      }
    );
  };

  // This render's actual column set — the fixed columns that are showing,
  // plus one Submission/Graders/Grade trio per assignment — and the
  // matching weight/min for each, built fresh per render since both vary
  // with this repo's assignment mix (unlike every other ported table's
  // fixed, module-level weights).
  const activeColumnKeys = useMemo(() => {
    const keys: string[] = ['member', 'repo', 'lastPush'];
    if (hasAssignments) keys.push('commits');
    if (hasAssignments && !isPushOnly) keys.push('autograding');
    if (!isIndividual) keys.push('contributions');
    if (anyImported) keys.push('imported');
    for (const a of assignments) keys.push(`s-${a.id}`, `g-${a.id}`, `gr-${a.id}`);
    // Its only control, Delete, is owner-only — left out entirely for a
    // read-only viewer (assistant) rather than rendered as an empty cell.
    if (canEdit) keys.push('actions');
    return keys;
  }, [hasAssignments, isPushOnly, isIndividual, anyImported, assignments, canEdit]);

  const columnWeights = useMemo(() => {
    const weights: Record<string, number> = { ...FIXED_COLUMN_WEIGHTS, actions: ACTIONS_WEIGHT };
    for (const a of assignments) {
      weights[`s-${a.id}`] = TRIO_WEIGHTS.submission;
      weights[`g-${a.id}`] = TRIO_WEIGHTS.graders;
      weights[`gr-${a.id}`] = TRIO_WEIGHTS.grade;
    }
    return weights;
  }, [assignments]);

  const columnMins = useMemo(() => {
    const mins: Record<string, number> = { ...FIXED_COLUMN_MINS, actions: ACTIONS_MIN };
    for (const a of assignments) {
      mins[`s-${a.id}`] = TRIO_MINS.submission;
      mins[`g-${a.id}`] = TRIO_MINS.graders;
      mins[`gr-${a.id}`] = TRIO_MINS.grade;
    }
    return mins;
  }, [assignments]);

  const { columnWidths, containerProps, overlayProps } = useProportionalTable({
    weights: columnWeights,
    activeKeys: activeColumnKeys,
    mins: columnMins,
    // No `collapsedWeights` override, unlike the quiz list: this table's
    // floor is already driven by the per-assignment trio columns' own mins
    // (Grade's, usually), not by Member's — so at the floor, Member's normal
    // 1.8 share already comes out well above its own min (confirmed live:
    // ~219px at a 2-assignment repo's floor vs. a 160px min and ~239px of
    // real avatar+name content). Shrinking it further here, the way the quiz
    // list's `collapsedWeights` does for ITS floor (which Member there IS the
    // biggest driver of), only breaks the one column that must stay legible
    // without freeing up room the trio columns weren't already getting from
    // the floor computation itself — confirmed live as student names
    // wrapping onto a third line once `member: 1.2` was in place.
    stickyKey: 'member',
  });

  const fixedColumns: ColumnsType<SubmissionsRepo> = [
    {
      title: isIndividual ? 'Student' : 'Team',
      key: 'member',
      width: columnWidths.member,
      render: (_: unknown, repo) =>
        isIndividual ? (
          repo.student ? (
            <UserThumbnailView user={repo.student} />
          ) : (
            <span className="text-sm text-ink-3">Invite pending</span>
          )
        ) : repo.team ? (
          <TeamThumbnailView team={repo.team} />
        ) : (
          <span className="text-sm text-ink-3">No team</span>
        ),
    },
    {
      title: web.terms.Repo,
      key: 'repo',
      width: columnWidths.repo,
      render: (_: unknown, repo) => {
        const projectUrl = repo.project_number ? web.project(repo.project_number) : null;
        return (
          <div className="flex items-center gap-1 min-w-0">
            <TextLink
              href={web.repo(repo.name)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 min-w-0"
              important
            >
              {web.isGitLab ? (
                <GitlabLogo size={14} className="shrink-0" />
              ) : (
                <IconBrandGithub size={14} className="shrink-0 text-ink-0" />
              )}
              <span className="truncate">{repo.name}</span>
            </TextLink>
            <RepoProjectLink projectUrl={projectUrl} />
          </div>
        );
      },
    },
    {
      title: 'Last push',
      key: 'lastPush',
      width: columnWidths.lastPush,
      render: (_: unknown, repo) => {
        const at = lastPush(repo);
        return at ? (
          <span className="text-ink-2">{dayjs(at).format('ddd MMM D, h:mm A')}</span>
        ) : (
          <span className="text-ink-3">—</span>
        );
      },
    },
    // Whether each of these actually shows is decided once, in
    // `activeColumnKeys` above — `pickActiveColumns` (below, at the real
    // `columns` prop) is what drops it, not a second condition here.
    {
      title: 'Commits',
      key: 'commits',
      width: columnWidths.commits,
      render: (_: unknown, repo: SubmissionsRepo) => {
        // The snapshot hangs off the submission row, so take the first one this
        // repo has — every assignment on it shares the same git history.
        const snapshot = assignments
          .map(a => rowFor(repo, a.id)?.analytics_snapshot)
          .find(sn => sn?.total_commits != null);
        if (!snapshot) return <span className="text-ink-3">—</span>;
        return (
          <CommitCount snapshot={snapshot} href={web.commits(repo.name)} size="lg" className="text-sm!" />
        );
      },
    },
    {
      title: 'Autograding',
      key: 'autograding',
      width: columnWidths.autograding,
      render: (_: unknown, repo: SubmissionsRepo) => (
        <AutogradingResultPill result={repo.autograding_result} org={org} repoName={repo.name} />
      ),
    },
    {
      title: 'Contributions',
      key: 'contributions',
      width: columnWidths.contributions,
      render: (_: unknown, repo: SubmissionsRepo) => (
        <ContributionsCell
          stats={repo.contribution_stats ?? null}
          error={repo.contributions_error ?? null}
          calculatedAt={repo.contributions_calculated_at ?? null}
          names={contributors}
        />
      ),
    },
    {
      title: 'Imported',
      key: 'imported',
      width: columnWidths.imported,
      render: (_: unknown, repo: SubmissionsRepo) => <ImportedBadge metadata={repo.metadata} />,
    },
  ];

  // Row-level actions. A row IS one student's (or team's) git repo, so these
  // act on the repo itself, not on any single assignment's submission.
  const actionsColumn: ColumnsType<SubmissionsRepo>[number] = {
    title: 'Actions',
    key: 'actions',
    width: columnWidths.actions,
    className: 'border-l border-line',
    render: (_: unknown, repo: SubmissionsRepo) => {
      return (
        <TableActionButtons
          onDelete={
            canEdit
              ? () => {
                  notify(ActionTypes.DELETE_REPO, `Deleting ${web.terms.repo}…`);
                  fetcher!.submit(
                    { action: ActionTypes.DELETE_REPO, repo: { id: repo.id, name: repo.name } },
                    { method: 'post', action: '?/deleteRepo', encType: 'application/json' }
                  );
                }
              : undefined
          }
          deleteConfirmTitle={`Delete ${web.terms.repo}`}
          deleteConfirmDescription={`This permanently deletes ${repo.name} on ${web.label} and every submission recorded against it.`}
        />
      );
    },
  };

  // The group header names which assignment a Submission/Graders/Grade trio
  // belongs to. With one assignment there is nothing to tell apart and the
  // page header already names it, so the trio sits flat instead.
  const groupPerAssignment = assignments.length > 1;

  const assignmentColumns = assignments.flatMap((assignment): ColumnsType<SubmissionsRepo> => {
    const trio: ColumnsType<SubmissionsRepo> = [
      {
        // Same submitted/not submitted pill a student sees on their own
        // Assignments table (CourseworkStatusPill) — the Late pill and waive
        // button join it, on their own line, only once the submission is
        // actually late. Matches the per-assignment grading page's merged
        // Submitted column.
        title: 'Submitted',
        key: `s-${assignment.id}`,
        width: columnWidths[`s-${assignment.id}`],
        className: 'border-l border-line',
        render: (_: unknown, repo: SubmissionsRepo) => {
          const ra = rowFor(repo, assignment.id);
          if (!ra) {
            return <CenteredCell main={<span className="text-ink-3">—</span>} />;
          }
          const isClosed = ra.status === 'CLOSED';
          const submittedAt = ra.closed_at ? new Date(ra.closed_at) : null;
          const isPushMode = assignment.submission_mode === 'REPO';
          const tip = isPushMode
            ? isClosed
              ? submittedAt
                ? `Last push ${submittedAt.toLocaleString()}`
                : `A push to the ${web.terms.repo} is the submission`
              : `No push to the ${web.terms.repo} yet`
            : isClosed
              ? 'Submitted'
              : undefined;
          const lateHours = ra.num_late_hours ?? 0;
          const extensionHours = ra.extension_hours ?? 0;
          const hasLateHours = lateHours > 0;
          const isLateOverride = Boolean(ra.is_late_override);
          const isLate = hasLateHours && !isLateOverride;
          const isExcused = hasLateHours && isLateOverride;
          const main = (
            <div className="flex flex-col gap-1">
              <Tooltip title={tip}>
                <CourseworkStatusPill status={isClosed ? 'SUBMITTED' : 'NOT_SUBMITTED'} />
              </Tooltip>
              {/* Unsubmitted shows the pill alone: num_late_hours counts
                  against now before a submission exists. A waiver still
                  shows its shield, to restore the penalty. */}
              {(isExcused || (isClosed && isLate)) && (
                <div className="inline-flex items-center gap-1 whitespace-nowrap">
                  {isClosed && isExcused && <LateWaivedChip />}
                  {isClosed && isLate && <LateChip hours={lateHours} />}
                  <LateShieldButton
                    overridden={isExcused}
                    visible={isClosed && isLate}
                    action={`/api/gitRepoAssignment/${classroom?.slug}?action=updateLateOverride`}
                    body={value => ({ git_repo_assignment_id: ra.id, is_late_override: value })}
                    actionType={ActionTypes.UPDATE_LATE_OVERRIDE}
                    labels={{
                      add: 'Waive late penalty',
                      remove: 'Restore late penalty',
                      adding: 'Waiving late penalty',
                      removing: 'Restoring late penalty',
                    }}
                    activeFill="orchid"
                    tooltip
                  />
                </div>
              )}
            </div>
          );
          const extra = isClosed && isLate && extensionHours > 0 && (
            <p className="text-xs italic text-blue-500">
              {extensionHours} extension hour{extensionHours !== 1 ? 's' : ''}
            </p>
          );
          return <CenteredCell main={main} extra={extra} />;
        },
      },
      {
        // Same treatment as the per-assignment grading page's and the
        // grading queue's own Grader column: an avatar (or the "None
        // assigned" placeholder) the owner clicks to reassign, an assistant
        // only reads.
        title: 'Grader',
        key: `g-${assignment.id}`,
        width: columnWidths[`g-${assignment.id}`],
        render: (_: unknown, repo: SubmissionsRepo) => {
          const ra = rowFor(repo, assignment.id);
          if (!ra) return null;
          const deadline = assignment.grader_deadline;
          const isOverdue = Boolean(deadline) && dayjs().isAfter(dayjs(deadline));
          const isGraded = (ra.grades?.length ?? 0) > 0;
          const overdueIcon = isOverdue && !isGraded && (
            <Tooltip title="Grading overdue">
              <IconAlertTriangle size={14} className="text-red-600 shrink-0" />
            </Tooltip>
          );
          const assigned = ra.graders ?? [];
          const names =
            assigned.length === 0 ? (
              <div className="flex items-center gap-2 min-w-0">
                <IconUserCircle
                  size={24}
                  stroke={1.75}
                  className="text-gray-300 dark:text-gray-600 shrink-0"
                />
                <span className="text-xs text-gray-500 dark:text-gray-400 truncate">
                  None assigned
                </span>
              </div>
            ) : (
              (() => {
                const first = assigned[0].grader;
                return (
                  <div className="flex items-center gap-2 min-w-0">
                    <Avatar
                      login={first.login}
                      image={(first as { image?: string | null }).image ?? null}
                      name={first.name}
                      seed={first.id}
                      size={22}
                    />
                    <span className="text-xs text-ink-1 truncate">
                      {first.name || first.login || 'Unknown'}
                    </span>
                    {assigned.length > 1 && (
                      <span className="text-xs text-ink-3 shrink-0">+{assigned.length - 1}</span>
                    )}
                  </div>
                );
              })()
            );

          // Who grades what is the owner's call. An assistant reads it —
          // they need to know whether a submission is theirs — but cannot
          // reassign it, here or through the Assign graders route, which is
          // requireClassroomAdmin on the server.
          if (!canEdit) {
            return (
              <CenteredCell
                main={
                  <div className="flex items-center gap-1.5 min-w-0">
                    {names}
                    {overdueIcon}
                  </div>
                }
              />
            );
          }

          // Stays listed even after leaving the grader pool, so they can still be unassigned.
          const byId = new Map<string, { label: string; value: string }>();
          for (const a of assistants) {
            if (a.login) byId.set(a.id, { label: a.name || a.login, value: a.login });
          }
          for (const { grader } of assigned) {
            if (grader.login && !byId.has(grader.id)) {
              byId.set(grader.id, { label: grader.name || grader.login, value: grader.login });
            }
          }
          const assignedLogins = new Set(
            assigned.map(g => g.grader.login).filter((v): v is string => v != null)
          );
          const choices = [...byId.values()].sort((a, b) => a.label.localeCompare(b.label));

          const picker = (
            <div className="flex flex-col divide-y divide-line min-w-44">
              {choices.length === 0 && (
                <span className="text-sm text-ink-3 py-1.5">No graders on the staff yet</span>
              )}
              {choices.map(c => (
                <label
                  key={c.value}
                  className="flex items-center gap-2 py-1.5 cursor-pointer text-sm text-ink-1"
                >
                  <Checkbox
                    checked={assignedLogins.has(c.value)}
                    onChange={e =>
                      graderHandler(
                        c.value,
                        assignment.id,
                        repo,
                        e.target.checked ? 'ADD' : 'REMOVE'
                      )
                    }
                  />
                  {c.label}
                </label>
              ))}
            </div>
          );

          const main = (
            <div className="flex items-center gap-1.5 min-w-0">
              <Popover trigger="click" placement="bottomLeft" content={picker}>
                <button type="button" className="cursor-pointer text-left">
                  {names}
                </button>
              </Popover>
              {overdueIcon}
            </div>
          );
          return <CenteredCell main={main} />;
        },
      },
      {
        title: 'Grade',
        key: `gr-${assignment.id}`,
        width: columnWidths[`gr-${assignment.id}`],
        render: (_: unknown, repo: SubmissionsRepo) => {
          const ra = rowFor(repo, assignment.id);
          if (!ra) return null;
          ra.repository = repo;
          ra.studentId = repo.student_id;
          ra.teamId = repo.team_id;
          const name =
            (isIndividual ? (repo.student?.name ?? repo.student?.login) : repo.team?.name) ||
            repo.name;
          // Feedback sits beside the grade, so it widens nothing: the editor
          // where it goes In Classmoji. On the issue, the Issue column (when
          // shown) already names it (#N, linked); this is icon-only, no
          // second #N.
          const feedback =
            assignment.feedback_place === 'IN_APP' && ra.staff_feedback ? (
              <SubmissionFeedbackButton
                submissionId={ra.id}
                name={name}
                feedback={ra.staff_feedback}
                editable={canWriteFeedback}
              />
            ) : assignment.feedback_place === 'ISSUE' && ra.provider_issue_number != null ? (
              <IssueFeedbackIcon
                href={web.issue(repo.name, ra.provider_issue_number)}
                ariaLabel={`Feedback on ${web.terms.issue} #${ra.provider_issue_number}`}
              />
            ) : null;
          const grades = ra.grades ?? [];
          const isGraded = grades.length > 0;
          const hasLateHours = (ra.num_late_hours ?? 0) > 0;
          const isExcused = Boolean(ra.is_late_override);
          // Must match the condition the Submission column's shield button reads.
          const finalGrade =
            hasLateHours && !isExcused && isGraded
              ? applyLatePenalty(
                  calculateNumericGrade(
                    grades.map(g => g.emoji),
                    emojiMappings as Record<string, number>
                  ),
                  {
                    id: ra.id,
                    num_late_hours: ra.num_late_hours,
                    is_late_override: ra.is_late_override,
                    assignment: { weight: 0 },
                  },
                  { late_penalty_points_per_hour: latePenaltyPointsPerHour }
                )
              : null;
          const countedEmoji =
            finalGrade !== null
              ? gradeToEmoji(finalGrade, emojiMappings as Record<string, number>)
              : null;
          const main = (
            <div className="flex items-center gap-1">
              <div className="flex items-center gap-1.5">
                {!isGraded ? (
                  <EmojiGrader
                    repositoryAssignment={
                      ra as Parameters<typeof EmojiGrader>[0]['repositoryAssignment']
                    }
                    emojiMappings={emojiMappings}
                    disabled={ra.regrade?.status === 'IN_REVIEW'}
                  />
                ) : (
                  <GradeBadges
                    grades={grades}
                    emojiMappings={emojiMappings}
                    showGraderTooltip={false}
                    repositoryAssignment={
                      ra as Parameters<typeof GradeBadges>[0]['repositoryAssignment']
                    }
                    regradeOpen={ra.regrade?.status === 'IN_REVIEW'}
                  />
                )}
                {countedEmoji && <CountedEmoji emoji={countedEmoji} size={18} arrowSize={12} />}
              </div>
              {feedback && <span className="inline-flex shrink-0">{feedback}</span>}
            </div>
          );
          return <CenteredCell main={main} />;
        },
      },
    ];

    return groupPerAssignment
      ? [
          {
            title: (
              <span className="inline-flex items-center gap-2">
                <span className="text-ink-1">{assignment.title}</span>
                <span className="text-xs font-normal text-ink-3">
                  {isPushOnly
                    ? ''
                    : assignment.submission_mode === 'REPO'
                      ? 'push'
                      : web.terms.issue}
                </span>
              </span>
            ),
            key: `a-${assignment.id}`,
            className: 'border-l border-line',
            children: trio,
          },
        ]
      : trio;
  });

  return (
    <div {...containerProps}>
      <Table<SubmissionsRepo>
        dataSource={repos}
        rowKey="id"
        columns={pickActiveColumns(
          [...fixedColumns, ...assignmentColumns, actionsColumn],
          activeColumnKeys
        )}
        rowHoverable={false}
        tableLayout="fixed"
        pagination={{ pageSize: 100, hideOnSinglePage: true }}
        locale={{
          emptyText: (
            <div className="text-center py-12 text-ink-3">
              <div className="font-medium">No student {web.terms.repos} yet</div>
              <div className="text-sm">Publish the {web.terms.repo} to create one per student.</div>
            </div>
          ),
        }}
      />
      <div {...overlayProps} />
    </div>
  );
};

export default SubmissionsTable;
