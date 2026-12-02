import { App, Alert, Button, Checkbox, Popover, Skeleton, Table, Tooltip } from 'antd';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import { gitContextFor, gitWeb, type ClassroomLike } from '~/utils/gitWeb';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  IconAlertTriangle,
  IconBrandGithub,
  IconCheck,
  IconLayoutKanban,
  IconTrash,
} from '@tabler/icons-react';
import { UserThumbnailView, TeamThumbnailView, EmojiGrader } from '~/components';
import { applyLatePenalty, calculateNumericGrade, gradeToEmoji } from '@classmoji/utils';
import UserAvatar from '~/components/shared/UserAvatar';
import { ActionTypes } from '~/constants';
import { useGlobalFetcher } from '~/hooks';
import useStore from '~/store';
import type { AssignmentRowData } from '~/components/features/assignments/AssignmentsTable';
import ImportedBadge from './ImportedBadge';
import GradeBadges from '~/components/features/grading/GradeBadges';
import { CountedEmoji, LateChip, LateWaivedChip } from '~/components/features/quiz/QuizGradeEmoji';
import { LateShieldButton } from '~/components/ui/buttons/LateOverrideButton';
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
  /** Points docked per hour late; the gap between a grade's own value and
   * the one that actually counts, shown beside it when it applies. */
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
  /** Unfiltered row count, for the footer. */
  total: number;
}

/** Shared "text, not a box" action style for Show analytics/Assign — same
 * class the Grading table uses, so the two read as one pattern. */
const textActionClass =
  'text-sm font-medium text-ink-1 hover:underline underline-offset-2 cursor-pointer';

const mainRowClass = 'flex items-center';
const extraRowClass = 'mt-0.5';

// Renders a column's optional second line twice — once for real, once as an
// invisible mirror above the main entry — so the main entry stays centered
// on the row's true height. Same helper as the Grading table's redesign.
const Centered = ({ main, extra }: { main: ReactNode; extra?: ReactNode }) => (
  <div>
    <div aria-hidden="true" className={`invisible ${extraRowClass}`}>
      {extra}
    </div>
    <div className={mainRowClass}>{main}</div>
    <div className={extraRowClass}>{extra}</div>
  </div>
);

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

  // Every visible column's own width, summed — same fixed-layout approach as
  // the Grading table, so the two read as the same table: a strict
  // table-layout instead of antd's default content-sized columns, capped to
  // this total (maxWidth, not width) so a wider container never stretches
  // every column to fill it, while a narrower one still shrinks the table
  // (scroll.x, plus the wrapping div's own overflow-x-auto).
  const scrollX =
    185 + // Student/Team
    215 + // Repository
    (autogradingEnabled ? 130 : 0) +
    (!isIndividual ? 280 : 0) + // Contributions
    (anyImported ? 140 : 0) +
    80 + // Issue
    90 + // Submitted
    122 + // Late
    150 + // Grade
    125 + // Grader
    (canDeleteSubmissions ? 66 : 0);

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

  // Inline GitHub-analytics drawer — row-level lazy load + cache, same
  // pattern as the Grading table's own Repository column. Keyed by the
  // repo's own id (this table's rowKey), not the submission id the
  // analytics endpoints take as a path param — the two are looked up
  // alongside each other wherever a fetch is kicked off.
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

  // Quietly prefetch — only for rows whose submission already has a
  // snapshot (no commits read yet = nothing worth flagging). Staggered so a
  // big roster doesn't fire every request at once.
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
        // First-ever open: flip it open a frame later so the CSS transition
        // actually plays (a freshly-mounted node has no prior painted state
        // to animate from).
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

  const columns: ColumnsType<SubmissionsRepo> = [
    {
      title: isIndividual ? 'Student' : 'Team',
      key: 'member',
      fixed: 'left',
      width: 185,
      render: (_: unknown, repo) =>
        isIndividual ? (
          repo.student ? (
            <UserThumbnailView user={repo.student} />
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
      width: 215,
      render: (_: unknown, repo) => {
        const projectUrl = repo.project_number ? web.project(repo.project_number) : null;
        const isAnalyticsOpen = openIds.has(repo.id);
        // Only known once this row's analytics has actually been fetched.
        const cacheEntry = analyticsCache[repo.id];
        const flagged =
          cacheEntry?.status === 'ready' && cacheEntry.data.snapshot
            ? hasAnomalies(cacheEntry.data.snapshot, cacheEntry.data.deadline)
            : false;
        const main = (
          <div className="flex items-center gap-1 min-w-0">
            <a
              href={web.repo(repo.name)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 min-w-0 text-ink-1 hover:underline underline-offset-2"
            >
              {web.isGitLab ? (
                <GitlabLogo size={14} />
              ) : (
                <IconBrandGithub size={14} className="shrink-0 text-gray-900 dark:text-gray-100" />
              )}
              <span className="truncate">{repo.name}</span>
            </a>
            {projectUrl && (
              <Tooltip title="Open Project">
                <Button
                  type="text"
                  size="small"
                  icon={<IconLayoutKanban size={16} className="text-gray-600 dark:text-gray-300" />}
                  href={projectUrl}
                  target="_blank"
                />
              </Tooltip>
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
              className={textActionClass}
            >
              {isAnalyticsOpen ? 'Hide analytics' : 'Show analytics'}
            </button>
            {flagged && (
              <Tooltip
                title={'This submission could use a closer look'}
                styles={{ container: { maxWidth: 190 } }}
              >
                <span className="text-gray-400 dark:text-gray-500">
                  <IconAlertTriangle size={18} />
                </span>
              </Tooltip>
            )}
          </div>
        );
        return (
          <div className="min-w-0 overflow-hidden">
            <Centered main={main} extra={extra} />
          </div>
        );
      },
    },
    ...(autogradingEnabled
      ? [
          {
            title: 'Autograding',
            key: 'autograding',
            width: 130,
            render: (_: unknown, repo: SubmissionsRepo) => (
              <AutogradingResultPill
                result={repo.autograding_result}
                org={org}
                repoName={repo.name}
              />
            ),
          },
        ]
      : []),
    ...(isIndividual
      ? []
      : [
          {
            title: 'Contributions',
            key: 'contributions',
            width: 280,
            render: (_: unknown, repo: SubmissionsRepo) => (
              <ContributionsCell
                stats={repo.contribution_stats ?? null}
                error={repo.contributions_error ?? null}
                calculatedAt={repo.contributions_calculated_at ?? null}
                names={contributors}
              />
            ),
          },
        ]),
    ...(anyImported
      ? [
          {
            title: 'Imported',
            key: 'imported',
            width: 140,
            render: (_: unknown, repo: SubmissionsRepo) => (
              <ImportedBadge metadata={repo.metadata} />
            ),
          },
        ]
      : []),
    {
      title: 'Issue',
      key: 'issue',
      width: 80,
      render: (_: unknown, repo) => {
        const n = repo.submission?.provider_issue_number;
        return n == null ? (
          <span className="text-ink-3">—</span>
        ) : (
          <a
            href={web.issue(repo.name, n)}
            target="_blank"
            rel="noreferrer"
            className="text-ink-1 hover:underline underline-offset-2 tabular-nums"
          >
            #{n}
          </a>
        );
      },
    },
    {
      title: 'Submitted',
      key: 'submission',
      width: 90,
      render: (_: unknown, repo) => {
        const s = repo.submission;
        if (!s) {
          return (
            <Centered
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
        const main = (
          <Tooltip title={tip}>
            {isClosed ? (
              <IconCheck size={18} className="text-ink-1" />
            ) : (
              <span className="text-ink-3">—</span>
            )}
          </Tooltip>
        );
        return <Centered main={main} />;
      },
    },
    {
      title: 'Late',
      key: 'late',
      width: 122,
      render: (_: unknown, repo) => {
        const s = repo.submission;
        if (!s) return <Centered main={<span className="text-ink-3">—</span>} />;
        const isClosed = s.status === 'CLOSED';
        const lateHours = s.num_late_hours ?? 0;
        const extensionHours = s.extension_hours ?? 0;
        const hasLateHours = lateHours > 0;
        const isLateOverride = Boolean(s.is_late_override);
        const isLate = hasLateHours && !isLateOverride;
        const isExcused = hasLateHours && isLateOverride;
        // Unsubmitted is its own dash, not "Xh late", same as the Grading table.
        const badge = !isClosed ? (
          <span className="text-ink-3">—</span>
        ) : isExcused ? (
          <LateWaivedChip />
        ) : isLate ? (
          <LateChip hours={lateHours} />
        ) : (
          <span className="text-xs text-gray-500 dark:text-gray-400">On time</span>
        );
        const main = (
          <div className="inline-flex items-center gap-2 whitespace-nowrap">
            {badge}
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
              tooltip
            />
          </div>
        );
        const extra = isClosed && isLate && extensionHours > 0 && (
          <p className="text-xs italic text-blue-500">
            {extensionHours} extension hour{extensionHours !== 1 ? 's' : ''}
          </p>
        );
        return <Centered main={main} extra={extra} />;
      },
    },
    {
      title: 'Grade',
      key: 'grade',
      width: 150,
      render: (_: unknown, repo) => {
        const s = repo.submission;
        if (!s) return null;
        s.repository = repo;
        s.studentId = repo.student_id;
        s.teamId = repo.team_id;
        const grades = s.grades ?? [];
        const isGraded = grades.length > 0;
        const hasLateHours = (s.num_late_hours ?? 0) > 0;
        const isExcused = Boolean(s.is_late_override);
        // The penalty only actually counts against the grade while it isn't
        // waived — same condition the Late column's shield button reads.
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
        // Graded: the badges themselves are the re-grade trigger.
        const main = (
          <div className="flex items-center gap-1.5">
            {!isGraded ? (
              grader(s)
            ) : (
              <GradeBadges
                grades={grades}
                emojiMappings={emojiMappings}
                showGraderTooltip={false}
                repositoryAssignment={
                  s as Parameters<typeof GradeBadges>[0]['repositoryAssignment']
                }
              />
            )}
            {countedEmoji && <CountedEmoji emoji={countedEmoji} size={18} arrowSize={12} />}
          </div>
        );
        return <Centered main={main} />;
      },
    },
    {
      title: 'Grader',
      key: 'graders',
      width: 125,
      render: (_: unknown, repo) => {
        const s = repo.submission;
        if (!s) return null;
        const deadline = assignment.grader_deadline;
        const isOverdue = Boolean(deadline) && dayjs().isAfter(dayjs(deadline));
        const isGraded = (s.grades?.length ?? 0) > 0;
        const overdueNotice = isOverdue && !isGraded && (
          <p className="pt-1 flex items-center gap-1 text-xs font-semibold text-red-600 whitespace-nowrap">
            <IconAlertTriangle size={13} className="shrink-0" />
            Grading overdue
          </p>
        );
        const assigned = s.graders ?? [];
        const names =
          assigned.length === 0 ? (
            <span className="text-ink-3">—</span>
          ) : (
            (() => {
              const first = assigned[0].grader;
              return (
                <div className="flex items-center gap-2 min-w-0">
                  <UserAvatar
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
          return <Centered main={names} extra={overdueNotice} />;
        }

        // Who is on this row stays listed and checked even once they have
        // left the grader pool, so they can still be unassigned.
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
          // Same spacing and divider rule as the Grading table's own picker.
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
          <Popover trigger="click" placement="bottomLeft" content={picker}>
            {assigned.length === 0 ? (
              <button type="button" className={textActionClass}>
                Assign
              </button>
            ) : (
              <button type="button" className="cursor-pointer text-left">
                {names}
              </button>
            )}
          </Popover>
        );
        return <Centered main={main} extra={overdueNotice} />;
      },
    },
    ...(canDeleteSubmissions
      ? [
          {
            title: '',
            key: 'delete',
            width: 66,
            align: 'right' as const,
            render: (_: unknown, repo: SubmissionsRepo) => {
              const s = repo.submission;
              if (!s) return null;
              return (
                <Tooltip title="Delete submission">
                  <button
                    type="button"
                    aria-label="Delete submission"
                    onClick={() => confirmDeleteSubmission(repo, s)}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-900/20"
                  >
                    <IconTrash size={18} />
                  </button>
                </Tooltip>
              );
            },
          },
        ]
      : []),
  ];

  // Shared by the table: each row's expand toggle is keyed by the repo's own
  // id, matching rowKey below.
  const expandableConfig = {
    expandedRowKeys: [...mountedIds],
    showExpandColumn: false,
    // The open/closed border lives on this class directly (not a `:has()`
    // match against the slide div inside) — `:has()` relies on a relational
    // style recalc that can lag a frame behind the class mutation, flashing
    // the row's un-overridden default border (near-black, antd's own
    // currentColor fallback) right as the slide starts opening.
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
            {/* Edge to edge with the table above — no inset margin/border of
                its own — just a light gray fill, same as the Grading table. */}
            <div className="bg-gray-50 dark:bg-gray-800/40 px-4 py-3">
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
            </div>
          </div>
        </div>
      );
    },
  };

  return (
    // align-middle centers Centered's mirror trick; the measure-row rule
    // keeps antd's hidden sizing row at zero height, same as the Grading table.
    <div className="[&_.ant-table-tbody_td]:!align-middle [&_.ant-table-tbody_td]:!py-1.5 [&_.ant-table-tbody_.ant-table-measure-row_td]:!p-0">
      <Table<SubmissionsRepo>
        dataSource={repos}
        rowKey="id"
        columns={columns}
        rowHoverable={false}
        size="middle"
        scroll={{ x: scrollX }}
        pagination={{ pageSize: 100, hideOnSinglePage: true }}
        expandable={expandableConfig}
        footer={() => (
          <span className="text-xs text-ink-3">
            Showing {repos.length} of {total} {isIndividual ? 'students' : 'teams'}
          </span>
        )}
        locale={{
          emptyText: (
            <div className="text-center py-12 text-gray-500">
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
    </div>
  );
};

export default SubmissionsTable;
