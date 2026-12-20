import { App, Alert, Checkbox, Popover, Skeleton, Table, Tooltip } from 'antd';
import { TestStudentTag } from '~/components/features/classroom/TestStudentTag';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import { CenteredCell } from '~/components/ui/display/CenteredCell';
import { gitContextFor, gitWeb, type ClassroomLike } from '~/utils/gitWeb';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  IconAlertTriangle,
  IconBrandGithub,
  IconCircleDot,
  IconExternalLink,
  IconUserCircle,
} from '@tabler/icons-react';
import {
  UserThumbnailView,
  TeamThumbnailView,
  EmojiGrader,
  TableActionButtons,
  TextLink,
} from '~/components';
import RepoProjectLink from '~/components/features/repositories/RepoProjectLink';
import { applyLatePenalty, calculateNumericGrade, gradeToEmoji } from '@classmoji/utils';
import { Avatar } from '@classmoji/ui-components';
import { ActionTypes } from '~/constants';
import { useGlobalFetcher, useProportionalTable } from '~/hooks';
import { pickActiveColumns } from '~/utils/proportionalColumns';
import useStore from '~/store';
import type { AssignmentRowData } from '~/components/features/assignments/AssignmentsTable';
import ImportedBadge from '~/components/features/repositories/ImportedBadge';
import GradeBadges from '~/components/features/grading/GradeBadges';
import RegradeRequestedButton from '~/components/features/grading/RegradeRequestedButton';
import RegradeAdjustedGrade from '~/components/features/grading/RegradeAdjustedGrade';
import type { RegradeSummary } from '@classmoji/services';
import {
  IssueFeedbackIcon,
  SubmissionFeedbackButton,
} from '~/components/features/assignments/SubmissionFeedback';
import type { StaffFeedbackView } from '~/utils/submissionFeedback';
import { CountedEmoji, LateChip, LateWaivedChip } from '~/components/features/quiz/QuizGradeEmoji';
import { LateShieldButton } from '~/components/ui/buttons/LateOverrideButton';
import { CourseworkStatusPill } from '~/components/features/assignments/CourseworkTags';
import {
  GitHubStatsPanel,
  hasAnomalies,
  type GitHubStatsSnapshot,
  type EligibleStudent,
} from '~/components/features/analytics';
import AutogradingResultPill from '~/components/features/AutogradingResultPill';
import { type AutogradingResultData } from '~/components/features/AutogradingResultCard';
import ContributionsCell, {
  type ContributorNames,
} from '~/components/features/repositories/ContributionsCell';
import type { RepoContributions } from '@classmoji/utils/repo-contributions';

interface AssignmentGrade {
  emoji: string;
  [key: string]: unknown;
}

interface AssignmentGraderRef {
  grader: { id: string; login: string | null; name: string | null; [key: string]: unknown };
  [key: string]: unknown;
}

/** This assignment's submission row on one student repo. */
export interface SubmissionRow {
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
  /** The submission's latest regrade request, open or already resolved, if any. */
  regrade?: RegradeSummary | null;
  analytics_snapshot?: {
    last_commit_at?: string | Date | null;
    total_commits?: number | null;
    fetched_at?: string | Date | null;
    /** The snapshot's commit list ({ sha, ts, … }), newest not guaranteed first. */
    commits?: unknown;
  } | null;
  repository?: { name: string; [key: string]: unknown } | null;
  assignment: { weight: number; submission_mode?: string; [key: string]: unknown };
  studentId?: string | null;
  teamId?: string | null;
  [key: string]: unknown;
}

export interface SubmissionsRepo {
  /** The class creator's own Student view: tagged, like any student otherwise. */
  is_test_student?: boolean;
  last_push_at?: string | Date | null;
  id: string;
  name: string;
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
  submission: SubmissionRow | null;
  project_number?: number | null;
  metadata?: unknown;
  autograding_result?: AutogradingResultData | null;
  /** Team repos: the last contributions calculation (read through readRepoContributions). */
  contribution_stats?: RepoContributions | null;
  contributions_calculated_at?: string | Date | null;
  contributions_error?: string | null;
  /**
   * This assignment's in-app feedback on the row's submission, where feedback
   * goes In Classmoji (null otherwise, and without a submission).
   */
  staff_feedback?: StaffFeedbackView | null;
  [key: string]: unknown;
}

interface Assistant {
  id: string;
  login: string | null;
  name: string | null;
  [key: string]: unknown;
}

export type SubmissionFilter = 'all' | 'ungraded' | 'late' | 'missing';

/** Whether a row passes the toolbar filter. Exported so the page can count. */
export const matchesFilter = (repo: SubmissionsRepo, filter: SubmissionFilter) => {
  const s = repo.submission;
  switch (filter) {
    case 'ungraded':
      return s?.status === 'CLOSED' && (s.grades?.length ?? 0) === 0;
    case 'late':
      return Boolean(s?.is_late) && !s?.is_late_override;
    case 'missing':
      return !s || s.status !== 'CLOSED';
    default:
      return true;
  }
};

interface SubmissionsTableProps {
  repositoryType: string;
  /** Whether the repository has autograding tests; without them the column is noise. */
  autogradingEnabled?: boolean;
  assignment: AssignmentRowData;
  repos: SubmissionsRepo[];
  assistants: Assistant[];
  emojiMappings: Record<string, unknown>;
  /** Points docked per hour late, for the counted-grade gap shown beside a late grade. */
  latePenaltyPointsPerHour: number;
  org: string;
  /** Classmoji names of the contributors the team repos' stats matched, by user id. */
  contributors?: ContributorNames;
  canManageGraders: boolean;
  /**
   * False for an ASSISTANT. Deleting a submission destroys its grades, and can
   * take the GitHub repository with it, so it stays with the people who own
   * the classroom. An assistant still opens every submission to grade it.
   */
  canDeleteSubmissions: boolean;
  /**
   * Whether the viewer may write feedback here (the classroom takes changes,
   * and they are not viewing as someone). Otherwise a text is shown read-only.
   */
  canWriteFeedback?: boolean;
  /** Unfiltered row count, for the footer. */
  total: number;
}

/** For a secondary row action like "Show analytics". */
const smallTextActionClass =
  'text-xs font-medium text-ink-1 hover:underline underline-offset-2 cursor-pointer';

type SubmissionColumnKey =
  | 'member'
  | 'repo'
  | 'autograding'
  | 'imported'
  | 'submission'
  | 'grade'
  | 'graders'
  | 'delete';

/** Each column's rough weight — bigger content need, bigger share. Member,
 * the sticky first column, is still the anchor against every small/content
 * column (~2x Grade, Submission, Graders, Delete), but sits just
 * under Repo on purpose: repo names run longer than people's names, so Repo
 * keeps a sliver more room; see `proportionalColumnWidths`. The issue number,
 * when there is one, rides inside the Repo cell instead of its own column. */
const SUBMISSION_COLUMN_WEIGHTS: Record<SubmissionColumnKey, number> = {
  member: 1.8,
  repo: 2.0,
  autograding: 1.0,
  imported: 0.9,
  submission: 1.2,
  grade: 0.8,
  graders: 1.2,
  delete: 1.2,
};
/** Each column's realistic minimum, in px. Delete is sized to its real
 * content (an icon + "Delete" label), which was previously under-specified
 * and clipped once the table neared its floor. Grade and Submission went the
 * other way: Grade's two icon buttons, and Submitted's two STACKED pills
 * (read each line's own width, not their stretched wrapper's, which had
 * inflated both to look far wider than either line actually needs) both need
 * well under their old minimums, which only stole share from Member for
 * nothing. */
const SUBMISSION_COLUMN_MINS: Partial<Record<SubmissionColumnKey, number>> = {
  member: 140,
  repo: 160,
  autograding: 90,
  imported: 90,
  submission: 125,
  grade: 90,
  graders: 130,
  delete: 130,
};

/**
 * The roster for one assignment: every student (or team) repo once, with this
 * assignment's submission state, graders and grade.
 */
const SubmissionsTable = ({
  repositoryType,
  autogradingEnabled = false,
  assignment,
  repos,
  assistants,
  emojiMappings,
  latePenaltyPointsPerHour,
  org,
  contributors = {},
  canManageGraders,
  canDeleteSubmissions,
  canWriteFeedback = false,
  total,
}: SubmissionsTableProps) => {
  const { fetcher, notify } = useGlobalFetcher();
  const { modal } = App.useApp();
  const { classroom } = useStore();
  // Github org or GitLab class subgroup, whichever this classroom is on.
  const gitCtx = gitContextFor(classroom as ClassroomLike | null);
  const web = gitWeb(gitCtx);
  const terms = web.terms;

  const isIndividual = repositoryType === 'INDIVIDUAL';
  const isPushMode = assignment.submission_mode === 'REPO';
  const grader = (s: SubmissionRow, children?: ReactNode) => (
    <EmojiGrader
      repositoryAssignment={s as Parameters<typeof EmojiGrader>[0]['repositoryAssignment']}
      emojiMappings={emojiMappings}
    >
      {children}
    </EmojiGrader>
  );
  // Only surface the "Imported" column when at least one repo carries imported data.
  const anyImported = repos.some(r => r.metadata != null && typeof r.metadata === 'object');

  const graderHandler = useCallback(
    (record: SubmissionsRepo, graderId: string, action: 'ADD' | 'REMOVE') => {
      const submission = record.submission;
      if (!submission) return;
      notify(
        action === 'ADD' ? ActionTypes.ADD_GRADER : ActionTypes.REMOVE_GRADER,
        action === 'ADD' ? 'Adding grader...' : 'Removing grader...'
      );
      fetcher!.submit(
        { gitRepoAssignmentId: submission.id, graderId },
        {
          method: action === 'ADD' ? 'post' : 'delete',
          action: `/api/gitRepoAssignment/${classroom?.slug}?action=${
            action === 'ADD' ? 'addGrader' : 'removeGrader'
          }`,
          encType: 'application/json',
        }
      );
    },
    [fetcher, notify, classroom?.slug]
  );

  const confirmDeleteSubmission = (repo: SubmissionsRepo, s: SubmissionRow) => {
    // Read straight off the box at confirm time: modal.confirm renders its
    // content once and does not re-render on state.
    const alsoRepo = { current: false };
    modal.confirm({
      title: 'Delete submission',
      content: (
        <div className="flex flex-col gap-3">
          <span>
            This removes <strong>{repo.name}</strong> from this assignment, along with its grades.
          </span>
          <Checkbox
            onChange={e => {
              alsoRepo.current = e.target.checked;
            }}
          >
            {web.isGitLab
              ? 'Also delete the Gitlab repository'
              : 'Also delete the Github repository'}
            <span className="block text-xs text-ink-3">
              Permanent, and removes every other assignment&rsquo;s submission on this {terms.repo}.
            </span>
          </Checkbox>
        </div>
      ),
      okText: 'Delete',
      okButtonProps: { danger: true },
      cancelText: 'Cancel',
      onOk: () => {
        notify(ActionTypes.DELETE_GIT_REPO_ASSIGNMENT, 'Deleting submission…');
        fetcher!.submit(
          { git_repo_assignment_id: s.id, delete_repository: alsoRepo.current },
          {
            method: 'post',
            action: `/api/gitRepoAssignment/${classroom?.slug}?action=deleteSubmission`,
            encType: 'application/json',
          }
        );
      },
    });
  };

  // Keyed by the repo's own id (this table's rowKey), not the submission id
  // the analytics endpoints take as a path param.
  type AnalyticsData = {
    snapshot: GitHubStatsSnapshot | null;
    deadline: string | null;
    repositoryId: string;
    students: EligibleStudent[];
  };
  type CacheEntry =
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ready'; data: AnalyticsData; refreshing?: boolean };

  const [mountedIds, setMountedIds] = useState<Set<string>>(new Set());
  const [openIds, setOpenIds] = useState<Set<string>>(new Set());
  const [analyticsCache, setAnalyticsCache] = useState<Record<string, CacheEntry>>({});

  const loadAnalytics = useCallback(async (cacheKey: string, submissionId: string) => {
    setAnalyticsCache(prev => {
      if (prev[cacheKey]?.status === 'ready') return prev;
      return { ...prev, [cacheKey]: { status: 'loading' } };
    });
    try {
      const res = await fetch(`/api/repos/${submissionId}/analytics`);
      if (!res.ok) {
        throw new Error((await res.text()) || `Failed (${res.status})`);
      }
      const data = (await res.json()) as AnalyticsData;
      setAnalyticsCache(prev => ({ ...prev, [cacheKey]: { status: 'ready', data } }));
    } catch (err) {
      setAnalyticsCache(prev => ({
        ...prev,
        [cacheKey]: { status: 'error', message: err instanceof Error ? err.message : String(err) },
      }));
    }
  }, []);

  const refreshAnalytics = useCallback(
    async (cacheKey: string, submissionId: string) => {
      setAnalyticsCache(prev => {
        const entry = prev[cacheKey];
        if (!entry || entry.status !== 'ready') return prev;
        return { ...prev, [cacheKey]: { ...entry, refreshing: true } };
      });
      try {
        const res = await fetch(`/api/repos/${submissionId}/refresh`, { method: 'POST' });
        if (!res.ok) throw new Error((await res.text()) || `Failed (${res.status})`);
        setTimeout(() => {
          void loadAnalytics(cacheKey, submissionId);
        }, 1200);
      } catch (err) {
        setAnalyticsCache(prev => ({
          ...prev,
          [cacheKey]: {
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          },
        }));
      }
    },
    [loadAnalytics]
  );

  // Staggered so a big roster doesn't fire every request at once.
  const fetchStartedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    let cancelled = false;
    const ids = repos
      .filter(r => r.submission?.analytics_snapshot)
      .map(r => ({ cacheKey: r.id, submissionId: r.submission!.id }));
    let idx = 0;

    const step = () => {
      if (cancelled) return;
      while (idx < ids.length && fetchStartedRef.current.has(ids[idx].cacheKey)) idx += 1;
      if (idx >= ids.length) return;
      const { cacheKey, submissionId } = ids[idx];
      idx += 1;
      fetchStartedRef.current.add(cacheKey);
      void loadAnalytics(cacheKey, submissionId);
      timeout = setTimeout(step, 150);
    };

    let timeout = setTimeout(step, 300);
    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, [repos, loadAnalytics]);

  const toggleAnalytics = useCallback(
    (repo: SubmissionsRepo) => {
      const submissionId = repo.submission?.id;
      if (!submissionId) return;
      setOpenIds(prev => {
        if (prev.has(repo.id)) {
          const next = new Set(prev);
          next.delete(repo.id);
          return next;
        }
        void loadAnalytics(repo.id, submissionId);
        setMountedIds(ids => (ids.has(repo.id) ? ids : new Set(ids).add(repo.id)));
        // Flip it open a frame later so the CSS transition plays (a
        // freshly-mounted node has no prior state to animate from).
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            setOpenIds(ids => new Set(ids).add(repo.id));
          });
        });
        return prev;
      });
    },
    [loadAnalytics]
  );

  const activeColumnKeys = useMemo<SubmissionColumnKey[]>(() => {
    const keys: SubmissionColumnKey[] = ['member', 'repo'];
    if (autogradingEnabled) keys.push('autograding');
    if (anyImported) keys.push('imported');
    keys.push('submission', 'grade', 'graders');
    if (canDeleteSubmissions) keys.push('delete');
    return keys;
  }, [autogradingEnabled, anyImported, canDeleteSubmissions]);

  const { columnWidths, containerProps, overlayProps } = useProportionalTable({
    weights: SUBMISSION_COLUMN_WEIGHTS,
    mins: SUBMISSION_COLUMN_MINS,
    activeKeys: activeColumnKeys,
  });

  const columns: ColumnsType<SubmissionsRepo> = [
    {
      title: isIndividual ? 'Student' : 'Team',
      key: 'member',
      width: columnWidths.member,
      render: (_: unknown, repo) =>
        isIndividual ? (
          repo.student ? (
            <div className="flex items-center gap-1.5 min-w-0">
              <UserThumbnailView user={repo.student} truncate />
              {repo.is_test_student && <TestStudentTag />}
            </div>
          ) : (
            <span className="text-sm text-ink-3">No student</span>
          )
        ) : repo.team ? (
          <TeamThumbnailView team={repo.team} />
        ) : (
          <span className="text-sm text-ink-3">No team</span>
        ),
    },
    {
      title: terms.Repo,
      key: 'repo',
      width: columnWidths.repo,
      render: (_: unknown, repo) => {
        const projectUrl = repo.project_number ? web.project(repo.project_number) : null;
        const issueNumber = repo.submission?.provider_issue_number;
        const isAnalyticsOpen = openIds.has(repo.id);
        const cacheEntry = analyticsCache[repo.id];
        const flagged =
          cacheEntry?.status === 'ready' && cacheEntry.data.snapshot
            ? hasAnomalies(cacheEntry.data.snapshot, cacheEntry.data.deadline)
            : false;
        const main = (
          <div className="flex items-center gap-1 min-w-0">
            <TextLink
              href={web.repo(repo.name)}
              target="_blank"
              rel="noreferrer"
              important
              className="inline-flex items-center gap-1.5 min-w-0"
              important
            >
              {web.isGitLab ? (
                <GitlabLogo size={14} />
              ) : (
                <IconBrandGithub size={14} className="shrink-0 text-ink-0" />
              )}
              <span className="truncate">{repo.name}</span>
            </TextLink>
            <RepoProjectLink projectUrl={projectUrl} />
            {issueNumber != null && (
              <span className="inline-flex shrink-0 items-center gap-1">
                <span className="text-ink-3">·</span>
                <IconCircleDot
                  size={13}
                  strokeWidth={2.5}
                  className="shrink-0 text-ink-1"
                  aria-hidden
                />
                <TextLink
                  href={web.issue(repo.name, issueNumber)}
                  target="_blank"
                  rel="noreferrer"
                  important
                  className="inline-flex items-center gap-1 tabular-nums"
                >
                  #{issueNumber}
                  <IconExternalLink size={12} className="shrink-0 text-ink-4" aria-hidden />
                </TextLink>
              </span>
            )}
          </div>
        );
        const extra = repo.submission && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-expanded={isAnalyticsOpen}
              onClick={event => {
                event.stopPropagation();
                toggleAnalytics(repo);
              }}
              className={smallTextActionClass}
            >
              {isAnalyticsOpen ? 'Hide analytics' : 'Show analytics'}
            </button>
            {flagged && (
              <Tooltip
                title={'This submission could use a closer look'}
                styles={{ container: { maxWidth: 190 } }}
              >
                {/* Same orange as the Submitted column's Late tag. */}
                <span className="text-[#D46B08]">
                  <IconAlertTriangle size={14} className="shrink-0" />
                </span>
              </Tooltip>
            )}
          </div>
        );
        return (
          <div className="min-w-0 overflow-hidden">
            <CenteredCell main={main} extra={extra} />
          </div>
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
      title: 'Imported',
      key: 'imported',
      width: columnWidths.imported,
      render: (_: unknown, repo: SubmissionsRepo) => <ImportedBadge metadata={repo.metadata} />,
    },
    {
      // Same submitted/not submitted pill a student sees on their own
      // Assignments table (CourseworkStatusPill) — the Late pill and waive
      // button join it, on their own line, only once the submission is
      // actually late. Matches the Grading page's merged Submitted column.
      title: 'Submitted',
      key: 'submission',
      width: columnWidths.submission,
      render: (_: unknown, repo) => {
        const s = repo.submission;
        if (!s) {
          return (
            <CenteredCell
              main={
                <Tooltip
                  title={`Sync the ${terms.repo} from the ${terms.Repos} page to create this student's submission row`}
                >
                  <span className="text-ink-3">—</span>
                </Tooltip>
              }
            />
          );
        }
        const isClosed = s.status === 'CLOSED';
        const submittedAt = s.closed_at ? new Date(s.closed_at) : null;
        const tip = isPushMode
          ? isClosed
            ? submittedAt
              ? `Last push ${submittedAt.toLocaleString()}`
              : `A push to the ${terms.repo} is the submission`
            : `No push to the ${terms.repo} yet`
          : isClosed
            ? 'Submitted'
            : undefined;
        const lateHours = s.num_late_hours ?? 0;
        const extensionHours = s.extension_hours ?? 0;
        const hasLateHours = lateHours > 0;
        const isLateOverride = Boolean(s.is_late_override);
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
                  body={value => ({ git_repo_assignment_id: s.id, is_late_override: value })}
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
      title: 'Grade',
      key: 'grade',
      width: columnWidths.grade,
      render: (_: unknown, repo) => {
        const s = repo.submission;
        if (!s) return null;
        s.repository = repo;
        s.studentId = repo.student_id;
        s.teamId = repo.team_id;
        const name =
          (isIndividual ? (repo.student?.name ?? repo.student?.login) : repo.team?.name) ||
          repo.name;
        const grades = s.grades ?? [];
        const isGraded = grades.length > 0;
        const hasLateHours = (s.num_late_hours ?? 0) > 0;
        const isExcused = Boolean(s.is_late_override);
        // Must match the condition the Late column's shield button reads.
        const finalGrade =
          hasLateHours && !isExcused && isGraded
            ? applyLatePenalty(
                calculateNumericGrade(
                  grades.map(g => g.emoji),
                  emojiMappings as Record<string, number>
                ),
                {
                  id: s.id,
                  num_late_hours: s.num_late_hours,
                  is_late_override: s.is_late_override,
                  assignment: { weight: 0 },
                },
                { late_penalty_points_per_hour: latePenaltyPointsPerHour }
              )
            : null;
        const countedEmoji =
          finalGrade !== null
            ? gradeToEmoji(finalGrade, emojiMappings as Record<string, number>)
            : null;
        const newGrade = (
          <>
            <GradeBadges
              grades={grades}
              emojiMappings={emojiMappings}
              showGraderTooltip={false}
              repositoryAssignment={s as Parameters<typeof GradeBadges>[0]['repositoryAssignment']}
              regradeOpen={s.regrade?.status === 'IN_REVIEW'}
            />
            {countedEmoji && <CountedEmoji emoji={countedEmoji} size={18} arrowSize={12} />}
          </>
        );
        const main = (
          <div className="flex items-center gap-1.5">
            {!isGraded ? (
              grader(s)
            ) : s.regrade?.status === 'APPROVED' ? (
              <RegradeAdjustedGrade
                previousGrade={s.regrade.previous_grade}
                currentEmojis={grades.map(g => g.emoji)}
              >
                {newGrade}
              </RegradeAdjustedGrade>
            ) : (
              newGrade
            )}
          </div>
        );
        const extra = s.regrade && (
          <RegradeRequestedButton
            submissionId={s.id}
            open={s.regrade.status === 'IN_REVIEW'}
            name={name}
            emojiMappings={emojiMappings}
          />
        );
        return <CenteredCell main={main} extra={extra} />;
      },
    },
    {
      title: 'Feedback',
      key: 'feedback',
      render: (_: unknown, repo) => {
        const s = repo.submission;
        if (!s) return null;
        const name =
          (isIndividual ? (repo.student?.name ?? repo.student?.login) : repo.team?.name) ||
          repo.name;
        if (assignment.feedback_place === 'IN_APP' && repo.staff_feedback) {
          return (
            <SubmissionFeedbackButton
              submissionId={s.id}
              name={name}
              feedback={repo.staff_feedback}
              editable={canWriteFeedback}
            />
          );
        }
        if (assignment.feedback_place === 'ISSUE' && s.provider_issue_number != null) {
          return (
            <IssueFeedbackIcon
              href={web.issue(repo.name, s.provider_issue_number)}
              ariaLabel={`Feedback on ${terms.issue} #${s.provider_issue_number}`}
            />
          );
        }
        return null;
      },
    },
    {
      title: 'Grader',
      key: 'graders',
      width: columnWidths.graders,
      render: (_: unknown, repo) => {
        const s = repo.submission;
        if (!s) return null;
        const deadline = assignment.grader_deadline;
        const isOverdue = Boolean(deadline) && dayjs().isAfter(dayjs(deadline));
        const isGraded = (s.grades?.length ?? 0) > 0;
        const overdueIcon = isOverdue && !isGraded && (
          <Tooltip title="Grading overdue">
            <IconAlertTriangle size={14} className="text-red-600 shrink-0" />
          </Tooltip>
        );
        const assigned = s.graders ?? [];
        const names =
          assigned.length === 0 ? (
            <div className="flex items-center gap-2 min-w-0">
              <IconUserCircle size={24} stroke={1.75} className="text-ink-ghost shrink-0" />
              <span className="text-xs text-ink-3 truncate">None assigned</span>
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

        if (!canManageGraders) {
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
        const byId = new Map<
          string,
          { id: string; login: string | null; name: string | null; image?: string | null }
        >();
        for (const a of assistants) {
          byId.set(a.id, {
            id: a.id,
            login: a.login,
            name: a.name,
            image: (a as { image?: string | null }).image ?? null,
          });
        }
        for (const { grader: g } of assigned) {
          if (!byId.has(g.id)) {
            byId.set(g.id, {
              id: g.id,
              login: g.login ?? null,
              name: g.name,
              image: (g as { image?: string | null }).image ?? null,
            });
          }
        }
        const assignedIds = new Set(assigned.map(a => a.grader.id));
        const choices = [...byId.values()].sort((a, b) =>
          (a.name || a.login || '').localeCompare(b.name || b.login || '')
        );

        const picker = (
          <div className="flex flex-col divide-y divide-line min-w-44">
            {choices.length === 0 && (
              <span className="text-sm text-ink-3 py-1.5">No graders on the staff yet</span>
            )}
            {choices.map(c => (
              <label
                key={c.id}
                className="flex items-center gap-2 py-1.5 cursor-pointer text-sm text-ink-1"
              >
                <Checkbox
                  checked={assignedIds.has(c.id)}
                  onChange={e => graderHandler(repo, c.id, e.target.checked ? 'ADD' : 'REMOVE')}
                />
                {c.name || c.login || 'Unknown'}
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
      title: '',
      key: 'delete',
      width: columnWidths.delete,
      align: 'right' as const,
      onCell: () => ({ style: { paddingLeft: 24 } }),
      render: (_: unknown, repo: SubmissionsRepo) => {
        const s = repo.submission;
        if (!s) return null;
        return (
          <TableActionButtons onDelete={() => confirmDeleteSubmission(repo, s)} skipDeleteConfirm />
        );
      },
    },
  ];

  // Must match rowKey below.
  const expandableConfig = {
    expandedRowKeys: [...mountedIds],
    showExpandColumn: false,
    // A direct class, not `:has()` — its relational recalc can lag a frame
    // and flash the default border as the slide starts opening.
    expandedRowClassName: (repo: SubmissionsRepo) =>
      `analytics-expanded-row${openIds.has(repo.id) ? ' is-open' : ''}`,
    expandedRowRender: (repo: SubmissionsRepo) => {
      const s = repo.submission;
      if (!s) return null;
      const entry = analyticsCache[repo.id];
      const isOpen = openIds.has(repo.id);
      return (
        <div className={`analytics-slide${isOpen ? ' is-open' : ''}`}>
          <div>
            <div className="bg-page-over px-4 py-3">
              {!entry || entry.status === 'loading' ? (
                <Skeleton active paragraph={{ rows: 4 }} />
              ) : entry.status === 'error' ? (
                <Alert
                  type="error"
                  showIcon
                  title="Couldn't load analytics"
                  description={entry.message}
                  closable
                />
              ) : (
                <GitHubStatsPanel
                  snapshot={entry.data.snapshot}
                  deadline={entry.data.deadline}
                  repositoryId={entry.data.repositoryId}
                  students={entry.data.students}
                  repoName={repo.name}
                  refreshing={Boolean(entry.refreshing)}
                  onRefresh={() => refreshAnalytics(repo.id, s.id)}
                />
              )}
              {!isIndividual && (
                <div className="mt-3 pt-3 border-t border-stone-200 dark:border-neutral-800">
                  <div className="text-xs font-medium text-ink-2 mb-1.5">Contributions</div>
                  <ContributionsCell
                    stats={repo.contribution_stats ?? null}
                    error={repo.contributions_error ?? null}
                    calculatedAt={repo.contributions_calculated_at ?? null}
                    names={contributors}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      );
    },
  };

  return (
    // align-middle centers CenteredCell's main+caption block. The analytics
    // row's own td stays at zero padding (its panel div supplies its own,
    // only while open) — the measure-row rule's same exemption, now for a
    // different row: !py-3's generated selector outranks the plain
    // `.analytics-expanded-row > td { padding: 0 !important }` rule in
    // global.css by specificity (two classes beat one, important or not),
    // so the closed row's td kept ~26px of padding even once its content
    // had correctly collapsed to zero — confirmed live.
    <div
      {...containerProps}
      className={`${containerProps.className} [&_.ant-table-tbody_td]:!align-middle [&_.ant-table-tbody_td]:!py-3 [&_.ant-table-tbody_.analytics-expanded-row_td]:!p-0`}
    >
      <Table<SubmissionsRepo>
        dataSource={repos}
        rowKey="id"
        columns={pickActiveColumns(columns, activeColumnKeys)}
        tableLayout="fixed"
        rowHoverable={false}
        size="middle"
        pagination={{ pageSize: 100, hideOnSinglePage: true }}
        expandable={expandableConfig}
        footer={() => (
          <span className="text-xs text-ink-3">
            Showing {repos.length} of {total} {isIndividual ? 'students' : 'teams'}
          </span>
        )}
        locale={{
          emptyText: (
            <div className="text-center py-12 text-ink-3">
              <div className="font-medium">
                {total === 0 ? `No student ${terms.repos} yet` : 'Nothing matches this filter'}
              </div>
              <div className="text-sm">
                {total === 0
                  ? `Publish the ${terms.repo} to create one per student.`
                  : 'Pick another filter or clear the search.'}
              </div>
            </div>
          ),
        }}
      />
      <div {...overlayProps} />
    </div>
  );
};

export default SubmissionsTable;
