import { Switch, Table, Skeleton, Alert, Popover, Checkbox, Tag, Tooltip } from 'antd';
import { useGitWeb } from '~/hooks/useGitWeb';
import { Link, useLocation, useParams } from 'react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useGlobalFetcher } from '~/hooks';
import { ActionTypes } from '~/constants';
import {
  IconCircleCheck,
  IconFileCheck,
  IconFileDescription,
  IconPencilCheck,
  IconClipboardList,
  IconClockExclamation,
  IconListDetails,
  IconChevronDown,
  IconChevronRight,
  IconBrandGithub,
  IconAlertTriangle,
  IconShieldFilled,
  IconShieldPlus,
} from '@tabler/icons-react';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import {
  GitHubStatsPanel,
  hasAnomalies,
  type GitHubStatsSnapshot,
  type EligibleStudent,
} from '~/components/features/analytics';
import dayjs from 'dayjs';
import { applyLatePenalty, calculateNumericGrade, gradeToEmoji } from '@classmoji/utils';
import Emoji from '~/components/ui/display/Emoji';
import useStore from '~/store';
import { EmojiGrader, SearchInput, UserThumbnailView } from '~/components';
import GradeBadges from '~/components/features/grading/GradeBadges';
import UserAvatar from '~/components/shared/UserAvatar';
import GradingWidgetsRow from './GradingWidgetsRow';
import type { TaOpsRow } from '~/components/features/dashboard/TAOpsTable';
import type { AssignmentHealthRow } from '~/components/features/dashboard/AssignmentHeatmap';

interface GradeEntry {
  id: string;
  emoji: string;
  grader?: { name: string | null } | null;
  token_transaction?: { amount: number } | null;
}

interface AssignmentInfo {
  title: string;
  grader_deadline: string | Date | null;
  submission_mode?: string;
}

interface StudentOrTeam {
  name?: string | null;
  login?: string | null;
  slug?: string | null;
  avatar_url?: string | null;
}

interface RepositoryInfo {
  id: string;
  name: string;
  student?: StudentOrTeam | null;
  team?: StudentOrTeam | null;
  student_id?: string | null;
  repository: { title: string };
}

interface AssignedGrader {
  grader: {
    id: string;
    name: string | null;
    login?: string | null;
    image?: string | null;
  };
}

/** A staff member eligible to be picked as a grader (ASSISTANT/TEACHER, is_grader). */
interface EligibleGrader {
  id: string;
  login: string | null;
  name: string | null;
  image?: string | null;
}

interface RepoAssignment {
  id: string;
  status: string;
  assignment_id: string;
  assignment: AssignmentInfo;
  grades: GradeEntry[];
  git_repo: RepositoryInfo;
  provider_issue_number?: number | null;
  closed_at?: string | Date | null;
  num_late_hours?: number;
  extension_hours?: number;
  is_late?: boolean;
  is_late_override?: boolean;
  /** Who this submission is assigned to grade — not who has graded it. */
  graders?: AssignedGrader[];
  /** Narrow projection the loader already includes for free — just enough to
   * tell whether this repo has ever had a snapshot computed, without the
   * full commits/contributors payload the analytics endpoint returns. */
  analytics_snapshot?: {
    total_commits: number;
    last_commit_at: string | Date | null;
    fetched_at: string | Date;
  } | null;
}

interface GradingProgressItem {
  id?: string;
  title: string;
  progress: number;
  student_deadline: string | Date | null;
  [key: string]: unknown;
}

interface RepositoryAssignmentsTableProps {
  allRepositoryAssignments: RepoAssignment[];
  repositoryAssignments: RepoAssignment[];
  emojiMappings:
    | Record<string, number>
    | { emoji: string; grade: number; [key: string]: unknown }[];
  /** Points docked per hour late; the gap between a grade's own value and
   * the one that actually counts, shown beside it when it applies. */
  latePenaltyPointsPerHour: number;
  /** Each assignment's first linked page, keyed by assignment id. */
  instructionPages?: Record<string, { id: string; title: string }>;
  /** The owner dashboard's own Grading progress / Assignment Health / TA
   * Operations data. */
  gradingProgress: GradingProgressItem[];
  assignmentHealth: AssignmentHealthRow[];
  taOpsRows: TaOpsRow[];
  /** The staff eligible to be picked as a grader — empty for an assistant,
   * who gets the read-only name (or dash) instead of the picker. */
  graderPool: EligibleGrader[];
}

/**
 * Resolve the Owner-cell subject for a grading row. The `git_repo` relation is
 * required by the DB FK, but loaders can null it out (see the student-loader
 * git_repo guard), so this must tolerate a null/undefined repo and a repo with
 * neither student nor team without throwing — yielding `undefined` so the Owner
 * cell renders empty rather than crashing the table.
 */
export const resolveOwner = (repo: RepositoryInfo | null | undefined) =>
  repo?.student ?? repo?.team ?? undefined;

type TabKey = 'overview' | 'submitted' | 'ungraded' | 'graded' | 'late' | 'missing' | 'all';

// The assignment submissions table's own filter pills (Ungraded, Late, Not
// submitted, All), plus Submitted and Graded back in their old relative
// positions (Submitted right after Needs attention, Graded right after
// Ungraded) — the same spots they held in this page's original tab strip.
const TAB_ORDER: { key: TabKey; label: string }[] = [
  { key: 'overview', label: 'Needs attention' },
  { key: 'submitted', label: 'Submitted' },
  { key: 'missing', label: 'Not submitted' },
  { key: 'ungraded', label: 'Ungraded' },
  { key: 'graded', label: 'Graded' },
  { key: 'late', label: 'Late' },
  { key: 'all', label: 'All' },
];

/** What each tab actually filters on, shown above its first group. */
const tabDescriptions: Record<TabKey, string> = {
  overview:
    "Submitted work that's still ungraded, plus anything ungraded past its grading deadline.",
  submitted: "Everything students have turned in, whether or not it's graded yet.",
  ungraded: 'Everything with no grade yet — submitted or not.',
  graded: 'Work that already has a grade.',
  late: 'Submitted after the deadline and not waived.',
  missing: "Work students haven't turned in yet.",
  all: 'Every submission in this classroom, whatever its status.',
};

interface EmptyState {
  icon: React.ComponentType<{ size?: number; className?: string; strokeWidth?: number }>;
  title: string;
  subtitle?: string;
}

const emptyStates: Record<TabKey, EmptyState> = {
  overview: {
    icon: IconCircleCheck,
    title: 'All caught up!',
    subtitle: 'No urgent grading tasks.',
  },
  submitted: {
    icon: IconFileCheck,
    title: 'Nothing submitted yet',
    subtitle: 'Submitted assignments will appear here.',
  },
  ungraded: {
    icon: IconPencilCheck,
    title: 'Nothing waiting to be graded',
    subtitle: 'Great job staying on top of grading.',
  },
  graded: {
    icon: IconClipboardList,
    title: 'No graded assignments yet',
    subtitle: 'Graded work will show up here.',
  },
  late: {
    icon: IconClockExclamation,
    title: 'Nothing late',
    subtitle: 'Everything came in on time.',
  },
  missing: {
    icon: IconFileDescription,
    title: 'All assignments submitted',
    subtitle: 'No outstanding work from students.',
  },
  all: {
    icon: IconListDetails,
    title: 'No assignments yet',
    subtitle: 'Nothing to show for this classroom.',
  },
};

const OWNER_COLUMN_WIDTH = 185;
/** Shared "text, not a box" action style for Grade/Assign grader. */
const textActionClass =
  'text-sm font-medium text-ink-1 hover:underline underline-offset-2 cursor-pointer';

// A row that just dropped out of the active tab's filter (e.g. it was just
// graded, in a tab that only shows ungraded work) stays visible for a beat,
// then fades out smoothly, instead of snapping out of the table the instant
// the data refetches.
const FADE_LINGER_MS = 700;
const FADE_DURATION_MS = 500;

const RepositoryAssignmentsTable = ({
  allRepositoryAssignments,
  repositoryAssignments,
  emojiMappings,
  latePenaltyPointsPerHour,
  instructionPages = {},
  gradingProgress,
  assignmentHealth,
  taOpsRows,
  graderPool,
}: RepositoryAssignmentsTableProps) => {
  const web = useGitWeb();
  const { classroom, role } = useStore();
  const { fetcher, notify } = useGlobalFetcher();
  // Reassigning graders is an owner/teacher call; an assistant gets the plain
  // name (or dash) the row already shows, same split as the dashboard widgets.
  const canAssignGrader = role === 'OWNER' || role === 'TEACHER';

  const graderHandler = useCallback(
    (record: RepoAssignment, graderId: string, action: 'ADD' | 'REMOVE') => {
      notify(
        action === 'ADD' ? ActionTypes.ADD_GRADER : ActionTypes.REMOVE_GRADER,
        action === 'ADD' ? 'Adding grader...' : 'Removing grader...'
      );
      fetcher!.submit(
        { gitRepoAssignmentId: record.id, graderId },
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

  const toggleLateOverride = useCallback(
    (record: RepoAssignment, waived: boolean) => {
      notify(
        ActionTypes.UPDATE_LATE_OVERRIDE,
        waived ? 'Restoring late penalty' : 'Waiving late penalty'
      );
      fetcher!.submit(
        { git_repo_assignment_id: record.id, is_late_override: !waived },
        {
          method: 'post',
          action: `/api/gitRepoAssignment/${classroom?.slug}?action=updateLateOverride`,
          encType: 'application/json',
        }
      );
    },
    [fetcher, notify, classroom?.slug]
  );
  // An owner is rarely a grader themselves, so "My assigned only" would most
  // often start on an empty queue; teachers and assistants, who this screen
  // was built for, keep the narrower default.
  const [showMyAssignments, setShowMyAssignments] = useState(() => role !== 'OWNER');
  const [active, setActive] = useState<TabKey>('overview');
  const [query, setQuery] = useState('');
  // Rows mid-fade: still rendered (and still in their group), but faded out
  // via onRow style below. Lets a just-graded row linger instead of vanishing
  // the instant the loader's revalidated data excludes it from this tab.
  const [fadingIds, setFadingIds] = useState<Set<string>>(new Set());
  const prevFilteredIdsRef = useRef<Set<string> | null>(null);
  const prevTabContextRef = useRef<{
    active: TabKey;
    showMyAssignments: boolean;
    query: string;
  } | null>(null);
  const fadeTimeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  useEffect(
    () => () => {
      for (const t of fadeTimeoutsRef.current.values()) clearTimeout(t);
    },
    []
  );
  const params = useParams();
  const classSlug = params.class as string | undefined;
  // Served under /assistant and /teacher; links stay under the same prefix.
  const rolePrefix = useLocation().pathname.split('/')[1] || 'assistant';

  // Inline GitHub-analytics drawer — row-level lazy load + cache.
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

  // Once a row's analytics has ever been opened it stays mounted (never
  // removed from `mountedIds`) so later open/close toggles are a pure CSS
  // class change on an element that already exists — closing can then just
  // transition out instead of the row vanishing the instant it's collapsed.
  // `openIds` is the visible on/off state the slide animation reads.
  const [mountedIds, setMountedIds] = useState<Set<string>>(new Set());
  const [openIds, setOpenIds] = useState<Set<string>>(new Set());
  const [analyticsCache, setAnalyticsCache] = useState<Record<string, CacheEntry>>({});
  // Rows group by assignment (the Assignment column moved into each group's
  // header), collapsed by assignment id; empty = every group shown, same as
  // a module card on the Modules page starting expanded.
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const toggleGroup = useCallback((assignmentId: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(assignmentId)) next.delete(assignmentId);
      else next.add(assignmentId);
      return next;
    });
  }, []);

  const loadAnalytics = useCallback(async (repoAssignmentId: string) => {
    setAnalyticsCache(prev => {
      if (prev[repoAssignmentId]?.status === 'ready') return prev;
      return { ...prev, [repoAssignmentId]: { status: 'loading' } };
    });
    try {
      const res = await fetch(`/api/repos/${repoAssignmentId}/analytics`);
      if (!res.ok) {
        throw new Error((await res.text()) || `Failed (${res.status})`);
      }
      const data = (await res.json()) as AnalyticsData;
      setAnalyticsCache(prev => ({
        ...prev,
        [repoAssignmentId]: { status: 'ready', data },
      }));
    } catch (err) {
      setAnalyticsCache(prev => ({
        ...prev,
        [repoAssignmentId]: {
          status: 'error',
          message: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  }, []);

  const refreshAnalytics = useCallback(
    async (repoAssignmentId: string) => {
      setAnalyticsCache(prev => {
        const entry = prev[repoAssignmentId];
        if (!entry || entry.status !== 'ready') return prev;
        return {
          ...prev,
          [repoAssignmentId]: { ...entry, refreshing: true },
        };
      });
      try {
        const res = await fetch(`/api/repos/${repoAssignmentId}/refresh`, {
          method: 'POST',
        });
        if (!res.ok) throw new Error((await res.text()) || `Failed (${res.status})`);
        // Give the trigger workflow a moment, then re-read the snapshot.
        setTimeout(() => {
          void loadAnalytics(repoAssignmentId);
        }, 1200);
      } catch (err) {
        setAnalyticsCache(prev => ({
          ...prev,
          [repoAssignmentId]: {
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          },
        }));
      }
    },
    [loadAnalytics]
  );

  // Quietly prefetch — only for rows that already have a snapshot
  // (analytics_snapshot is non-null in the loader's own data, no extra
  // request needed to know that). A row with no snapshot yet has nothing to
  // flag regardless (no commits read = no anomaly possible), so there's
  // nothing worth prefetching there; a row that already has one is exactly
  // the one worth checking for a flagged condition on load. Staggered so a
  // big classroom doesn't fire them all at once. `fetchStartedRef` is
  // separate from `analyticsCache` so a rerun of this effect (e.g. after
  // the loader revalidates) never re-queues a row it already started, even
  // before that fetch has resolved.
  const fetchStartedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    let cancelled = false;
    const ids = allRepositoryAssignments.filter(r => r.analytics_snapshot).map(r => r.id);
    let idx = 0;

    const step = () => {
      if (cancelled) return;
      while (idx < ids.length && fetchStartedRef.current.has(ids[idx])) idx += 1;
      if (idx >= ids.length) return;
      const id = ids[idx];
      idx += 1;
      fetchStartedRef.current.add(id);
      void loadAnalytics(id);
      timeout = setTimeout(step, 150);
    };

    let timeout = setTimeout(step, 300);
    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, [allRepositoryAssignments, loadAnalytics]);

  const toggleAnalytics = useCallback(
    (repoAssignmentId: string) => {
      setOpenIds(prev => {
        if (prev.has(repoAssignmentId)) {
          // Closing: the row stays mounted (still in mountedIds), so
          // dropping `is-open` here just plays the slide-closed transition
          // on an element that already exists — no unmount, no timer.
          const next = new Set(prev);
          next.delete(repoAssignmentId);
          return next;
        }
        void loadAnalytics(repoAssignmentId);
        setMountedIds(ids => (ids.has(repoAssignmentId) ? ids : new Set(ids).add(repoAssignmentId)));
        // First-ever open: the row mounts closed this render; opening it in
        // the very same tick would skip the transition (no prior painted
        // state to animate from), so flip it open a frame later instead.
        // Already-mounted rows harmlessly re-flip the same way.
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            setOpenIds(ids => new Set(ids).add(repoAssignmentId));
          });
        });
        return prev;
      });
    },
    [loadAnalytics]
  );

  const searched = showMyAssignments ? repositoryAssignments : allRepositoryAssignments;

  // The search box narrows by the row's owner (student or team) or its
  // repository name — same fields the assignment submissions table's own
  // search matches on.
  const queried = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return searched;
    return searched.filter(a => {
      const owner = resolveOwner(a.git_repo);
      const who = `${owner?.name ?? ''} ${owner?.login ?? ''} ${owner?.slug ?? ''}`;
      return `${who} ${a.git_repo?.name ?? ''}`.toLowerCase().includes(q);
    });
  }, [searched, query]);

  const counts = useMemo(() => {
    const submitted = queried.filter(a => a.status === 'CLOSED');
    const missing = queried.filter(a => a.status === 'OPEN');
    const ungraded = queried.filter(a => !a.grades || a.grades.length === 0);
    const graded = queried.filter(a => a.grades?.length > 0);
    const late = queried.filter(a => Boolean(a.is_late) && !a.is_late_override);
    const overview = queried
      .filter(
        a =>
          (a.status === 'CLOSED' && (!a.grades || a.grades.length === 0)) ||
          (dayjs().isAfter(dayjs(a.assignment.grader_deadline)) &&
            (!a.grades || a.grades.length === 0))
      )
      .slice(0, 10);
    return {
      overview: overview.length,
      submitted: submitted.length,
      ungraded: ungraded.length,
      graded: graded.length,
      late: late.length,
      missing: missing.length,
      all: queried.length,
    };
  }, [queried]);

  const filtered = useMemo(() => {
    switch (active) {
      case 'submitted':
        return queried.filter(a => a.status === 'CLOSED');
      case 'missing':
        return queried.filter(a => a.status === 'OPEN');
      case 'ungraded':
        return queried.filter(a => !a.grades || a.grades.length === 0);
      case 'graded':
        return queried.filter(a => a.grades?.length > 0);
      case 'late':
        return queried.filter(a => Boolean(a.is_late) && !a.is_late_override);
      case 'all':
        return queried;
      case 'overview':
      default:
        return queried
          .filter(
            a =>
              (a.status === 'CLOSED' && (!a.grades || a.grades.length === 0)) ||
              (dayjs().isAfter(dayjs(a.assignment.grader_deadline)) &&
                (!a.grades || a.grades.length === 0))
          )
          .slice(0, 10);
    }
  }, [active, queried]);

  // A row that just stopped matching the active tab's filter (graded, in a
  // tab that only shows ungraded work) keeps rendering — faded via onRow
  // below — for one beat before it's actually dropped. Switching tabs, the My
  // assigned only toggle or the search box is a deliberate context change,
  // not a quiet data update, so that resets the baseline instead of fading
  // the old set away.
  useEffect(() => {
    const currentIds = new Set(filtered.map(r => r.id));
    const tabContext = { active, showMyAssignments, query };
    const prevContext = prevTabContextRef.current;
    const contextChanged =
      !prevContext ||
      prevContext.active !== tabContext.active ||
      prevContext.showMyAssignments !== tabContext.showMyAssignments ||
      prevContext.query !== tabContext.query;
    prevTabContextRef.current = tabContext;

    if (contextChanged) {
      for (const t of fadeTimeoutsRef.current.values()) clearTimeout(t);
      fadeTimeoutsRef.current.clear();
      setFadingIds(new Set());
      prevFilteredIdsRef.current = currentIds;
      return;
    }

    const prevIds = prevFilteredIdsRef.current;
    if (prevIds) {
      const dropped = [...prevIds].filter(id => !currentIds.has(id) && !fadeTimeoutsRef.current.has(id));
      if (dropped.length > 0) {
        setFadingIds(prev => {
          const next = new Set(prev);
          for (const id of dropped) next.add(id);
          return next;
        });
        for (const id of dropped) {
          const timeout = setTimeout(() => {
            setFadingIds(prev => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
            fadeTimeoutsRef.current.delete(id);
          }, FADE_LINGER_MS + FADE_DURATION_MS);
          fadeTimeoutsRef.current.set(id, timeout);
        }
      }
    }
    prevFilteredIdsRef.current = new Set([...currentIds, ...fadeTimeoutsRef.current.keys()]);
  }, [filtered, active, showMyAssignments, query]);

  // The rows actually rendered: the tab's current matches, plus any still
  // fading out (looked up from the searched-and-queried list, since the
  // filter is exactly why they're no longer in `filtered`).
  const displayedRows = useMemo(() => {
    if (fadingIds.size === 0) return filtered;
    const filteredIds = new Set(filtered.map(r => r.id));
    const lingering = queried.filter(r => fadingIds.has(r.id) && !filteredIds.has(r.id));
    return lingering.length === 0 ? filtered : [...filtered, ...lingering];
  }, [filtered, fadingIds, queried]);

  // The active tab's rows, grouped by assignment in their first-seen order
  // (the service's own order), each group collapsible on its own.
  const groups = useMemo(() => {
    const byAssignment = new Map<
      string,
      {
        assignmentId: string;
        title: string;
        deadline: string | Date | null;
        rows: RepoAssignment[];
      }
    >();
    for (const row of displayedRows) {
      const existing = byAssignment.get(row.assignment_id);
      if (existing) existing.rows.push(row);
      else
        byAssignment.set(row.assignment_id, {
          assignmentId: row.assignment_id,
          title: row.assignment.title,
          // Every row in a group shares this assignment, and so its deadline.
          deadline: row.assignment.grader_deadline,
          rows: [row],
        });
    }
    return [...byAssignment.values()];
  }, [displayedRows]);

  useEffect(() => {
    // When switching data sources, reset page implicitly via key (Table handles this)
  }, [showMyAssignments]);

  // Owner + Repository + Issue + Submitted + Grade + Grader + Grading
  // Deadline — the sum of every column's own width. Commits/Last
  // push/Contributions moved into the analytics panel ("Show analytics"),
  // so there's no separate column repeating that same data.
  const scrollX = 185 + 215 + 80 + 145 + 135 + 125;

  // Built per group: whether a submission's "owner" cell says Student or Team
  // depends on that assignment's own repo type, not one label for every row.
  const buildColumns = (ownerLabel: string) => [
    {
      title: ownerLabel,
      dataIndex: ['git_repo'],
      key: 'student',
      width: OWNER_COLUMN_WIDTH,
      ellipsis: true,
      render: (repo: RepositoryInfo | null | undefined) => {
        const user = resolveOwner(repo);
        return (
          <span data-testid="grading-owner-cell">
            <UserThumbnailView user={user} truncate />
          </span>
        );
      },
    },
    {
      title: web.terms.Repo,
      dataIndex: ['git_repo', 'repository', 'title'],
      key: 'repository',
      width: 215,
      render: (_: unknown, record: RepoAssignment) => {
        const isAnalyticsOpen = openIds.has(record.id);
        // Only known once this row's analytics has actually been fetched —
        // the badge reflects what's already been loaded this session, not a
        // proactive check of every row up front.
        const cacheEntry = analyticsCache[record.id];
        const flagged =
          cacheEntry?.status === 'ready' && cacheEntry.data.snapshot
            ? hasAnomalies(cacheEntry.data.snapshot, cacheEntry.data.deadline)
            : false;
        return (
          <div className="min-w-0 overflow-hidden">
            {/* Same repo link as the assignment page's own submissions
                table: opens the actual repo (not the repository template)
                in a new tab. */}
            <a
              href={web.repo(record.git_repo.name)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 min-w-0 max-w-full text-ink-1 hover:underline underline-offset-2 mb-1"
            >
              {web.isGitLab ? (
                <GitlabLogo size={14} className="shrink-0" />
              ) : (
                <IconBrandGithub size={14} className="shrink-0 text-gray-900 dark:text-gray-100" />
              )}
              <span className="truncate">{record.git_repo.name}</span>
            </a>
            {classSlug && (
              <div className="flex flex-col items-start">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-expanded={isAnalyticsOpen}
                    onClick={event => {
                      event.stopPropagation();
                      toggleAnalytics(record.id);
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
              </div>
            )}
          </div>
        );
      },
    },
    {
      title: 'Issue',
      key: 'issue',
      width: 80,
      render: (_: unknown, record: RepoAssignment) =>
        record.provider_issue_number == null ? (
          <span className="text-ink-3">—</span>
        ) : (
          <a
            href={web.issue(record.git_repo.name, record.provider_issue_number)}
            target="_blank"
            rel="noreferrer"
            className="text-ink-1 hover:underline underline-offset-2 tabular-nums"
          >
            #{record.provider_issue_number}
          </a>
        ),
    },
    {
      title: 'Submitted',
      key: 'status',
      width: 145,
      render: (_: unknown, record: RepoAssignment) => {
        const isClosed = record.status === 'CLOSED';
        const isPushMode = record.assignment.submission_mode === 'REPO';
        const lateHours = record.num_late_hours ?? 0;
        const extensionHours = record.extension_hours ?? 0;
        const hasLateHours = lateHours > 0;
        const isLateOverride = Boolean(record.is_late_override);
        const isLate = hasLateHours && !isLateOverride;
        const isExcused = hasLateHours && isLateOverride;
        const submittedAt = record.closed_at ? new Date(record.closed_at) : null;
        const tip = isPushMode
          ? isClosed
            ? submittedAt
              ? `Last push ${submittedAt.toLocaleString()}`
              : `A push to the ${web.terms.repo} is the submission`
            : `No push to the ${web.terms.repo} yet`
          : isClosed
            ? 'Submitted'
            : undefined;
        return (
          <div className="flex flex-col items-start gap-1">
            <div className="flex items-center gap-1.5">
              <Tooltip title={tip}>
                {isClosed ? (
                  <IconCircleCheck size={18} className="text-ink-1" />
                ) : (
                  <span className="text-ink-3">—</span>
                )}
              </Tooltip>
              {isLate && (
                <Tag color="orange" variant="filled" className="m-0 text-xs leading-4">
                  Late
                </Tag>
              )}
              {isExcused && (
                <Tag color="green" variant="filled" className="m-0 text-xs leading-4">
                  Excused
                </Tag>
              )}
              {(isLate || isExcused) && (
                <Tooltip title={isExcused ? 'Restore late penalty' : 'Waive late penalty'}>
                  <button
                    type="button"
                    aria-label={isExcused ? 'Restore late penalty' : 'Waive late penalty'}
                    onClick={() => toggleLateOverride(record, isExcused)}
                    className="-ml-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-neutral-800 dark:hover:text-gray-200"
                  >
                    {isExcused ? <IconShieldFilled size={16} /> : <IconShieldPlus size={16} />}
                  </button>
                </Tooltip>
              )}
            </div>
            {isLate && (
              <div className="flex flex-col gap-0.5">
                {extensionHours > 0 && (
                  <p className="text-xs italic text-blue-500">
                    {extensionHours} extension hour{extensionHours !== 1 ? 's' : ''}
                  </p>
                )}
                <p className="text-xs italic text-red-500">
                  {lateHours} hour{lateHours !== 1 ? 's' : ''} late
                </p>
              </div>
            )}
          </div>
        );
      },
    },
    {
      title: 'Grade',
      key: 'grades',
      dataIndex: ['grades'],
      width: 135,
      render: (grades: GradeEntry[], record: RepoAssignment) => {
        const grader = {
          id: record.id,
          assignment_id: record.assignment_id,
          studentId: record.git_repo.student_id ?? undefined,
          grades: record.grades,
          repository: record.git_repo,
        };
        // Ungraded: the trigger IS the "Grade" prompt. Graded: the badges
        // themselves are the trigger, so re-grading doesn't need its own
        // separate button.
        const content =
          !grades || grades.length === 0 ? (
            <div className="flex flex-col items-start gap-1">
              <EmojiGrader
                repositoryAssignment={grader}
                emojiMappings={emojiMappings as Record<string, unknown>}
              />
              <div className="text-xs text-ink-3">No grades yet</div>
            </div>
          ) : (
            <GradeBadges
              grades={grades}
              emojiMappings={emojiMappings as Record<string, unknown>}
              showGraderTooltip={false}
              repositoryAssignment={grader}
            />
          );
        const hasLateHours = (record.num_late_hours ?? 0) > 0;
        const isExcused = Boolean(record.is_late_override);
        if (!hasLateHours) return content;
        // The penalty only actually counts against the grade while it isn't
        // waived — same condition the Submitted column's shield button reads.
        const finalGrade =
          !isExcused && grades && grades.length > 0
            ? applyLatePenalty(
                calculateNumericGrade(
                  grades.map(g => g.emoji),
                  emojiMappings as Record<string, number>
                ),
                {
                  id: record.id,
                  num_late_hours: record.num_late_hours,
                  is_late_override: record.is_late_override,
                  assignment: { weight: 0 },
                },
                { late_penalty_points_per_hour: latePenaltyPointsPerHour }
              )
            : null;
        if (finalGrade === null) return content;
        return (
          <div className="flex flex-col gap-0.5">
            {content}
            <span className="flex items-center gap-1 text-xs text-ink-3 whitespace-nowrap">
              <Emoji
                emoji={gradeToEmoji(finalGrade, emojiMappings as Record<string, number>)}
                fontSize={14}
              />
              with late penalty
            </span>
          </div>
        );
      },
    },
    {
      title: 'Grader',
      key: 'graders',
      width: 125,
      render: (_: unknown, record: RepoAssignment) => {
        const deadline = record.assignment.grader_deadline;
        const isOverdue = Boolean(deadline) && dayjs().isAfter(dayjs(deadline));
        const isGraded = (record.grades?.length ?? 0) > 0;
        const overdueNotice = isOverdue && !isGraded && (
          <p className="pt-1 flex items-center gap-1 text-xs font-semibold text-red-600">
            <IconAlertTriangle size={13} className="shrink-0" />
            Grading overdue
          </p>
        );
        const assigned = record.graders ?? [];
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
                    image={first.image}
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

        if (!canAssignGrader) {
          return (
            <div className="flex flex-col items-start gap-0.5">
              {names}
              {overdueNotice}
            </div>
          );
        }

        // Who is on this row stays listed and checked even once they have
        // left the grader pool, so they can still be unassigned.
        const byId = new Map<string, EligibleGrader>();
        for (const g of graderPool) byId.set(g.id, g);
        for (const { grader } of assigned) {
          if (!byId.has(grader.id)) {
            byId.set(grader.id, {
              id: grader.id,
              login: grader.login ?? null,
              name: grader.name,
              image: grader.image,
            });
          }
        }
        const assignedIds = new Set(assigned.map(a => a.grader.id));
        const choices = [...byId.values()].sort((a, b) =>
          (a.name || a.login || '').localeCompare(b.name || b.login || '')
        );

        const picker = (
          // Same spacing and divider rule as the repository page's own
          // grader picker, so the two read as one pattern.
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
                  onChange={e =>
                    graderHandler(record, c.id, e.target.checked ? 'ADD' : 'REMOVE')
                  }
                />
                {c.name || c.login || 'Unknown'}
              </label>
            ))}
          </div>
        );

        return (
          <div className="flex flex-col items-start gap-0.5">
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
            {overdueNotice}
          </div>
        );
      },
    },
  ];

  // Shared by every group's table: each row's expand toggle is keyed by its
  // own id, so it works the same whichever group's table renders it.
  const expandableConfig = {
    expandedRowKeys: [...mountedIds],
    showExpandColumn: false,
    // The open/closed border lives on this class directly (not a `:has()`
    // match against the slide div inside) — `:has()` relies on a relational
    // style recalc that can lag a frame behind the class mutation, flashing
    // the row's un-overridden default border (near-black, antd's own
    // currentColor fallback) right as the slide starts opening.
    expandedRowClassName: (record: RepoAssignment) =>
      `analytics-expanded-row${openIds.has(record.id) ? ' is-open' : ''}`,
    expandedRowRender: (record: RepoAssignment) => {
      const entry = analyticsCache[record.id];
      const isOpen = openIds.has(record.id);
      return (
        <div className={`analytics-slide${isOpen ? ' is-open' : ''}`}>
          <div>
            {/* Edge to edge with the table above — no inset margin/border of
                its own — just a light gray fill. */}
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
                  repoName={record.git_repo.name}
                  refreshing={Boolean(entry.refreshing)}
                  onRefresh={() => refreshAnalytics(record.id)}
                />
              )}
            </div>
          </div>
        </div>
      );
    },
  };

  return (
    <div className="flex flex-col">
      <div className="mt-2 mb-4 sm:min-h-8">
        <h1 className="text-base font-semibold text-gray-600 dark:text-gray-400">Grading</h1>
      </div>

      {/* Classroom-wide operational data; an assistant's own grading queue
          stays just the queue, same as the dashboard not existing for them. */}
      {(role === 'OWNER' || role === 'TEACHER') && (
        <div className="mb-4">
          <GradingWidgetsRow
            gradingProgress={gradingProgress}
            assignmentHealth={assignmentHealth}
            taOpsRows={taOpsRows}
          />
        </div>
      )}

      {/* Toolbar: filters on the left (same pill style, order and counts as
          the assignment submissions table's own toolbar), search and the My
          assigned only toggle on the right. */}
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <div
          role="tablist"
          aria-label="Filter submissions"
          className="flex gap-1 p-1 rounded-lg bg-stone-100 dark:bg-neutral-800"
        >
          {TAB_ORDER.map(tab => {
            const isActive = tab.key === active;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                data-testid={`grading-tab-${tab.key}`}
                aria-selected={isActive}
                data-active={isActive ? 'true' : 'false'}
                onClick={() => setActive(tab.key)}
                className={`h-7 px-2.5 rounded-md text-xs font-medium transition-colors ${
                  isActive
                    ? 'bg-white dark:bg-neutral-900 text-ink-1 ring-1 ring-line'
                    : 'text-ink-2 hover:text-ink-1'
                }`}
              >
                {tab.label}
                <span className="ml-1.5 tabular-nums text-gray-400 dark:text-gray-500">
                  {counts[tab.key]}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-ink-2 cursor-pointer whitespace-nowrap">
            <span className="font-medium">My assigned only</span>
            <Switch
              size="small"
              onChange={value => setShowMyAssignments(value)}
              checked={showMyAssignments}
            />
          </label>
          <SearchInput
            query={query}
            setQuery={setQuery}
            placeholder="Search by name or login..."
            className=""
            width="18rem"
          />
        </div>
      </div>

      <section className="rounded-2xl bg-panel border border-line p-4 sm:p-5 min-h-[calc(100vh-10rem)] flex flex-col">
        <p className="mb-3 text-xs text-ink-3">{tabDescriptions[active]}</p>
        {filtered.length === 0 ? (
          (() => {
            const { icon: Icon, title, subtitle } = emptyStates[active];
            return (
              <div className="flex-1 flex flex-col items-center justify-center text-center gap-3">
                <Icon size={36} strokeWidth={1.5} className="text-ink-4" />
                <div>
                  <div className="text-sm font-semibold text-ink-1">{title}</div>
                  {subtitle && <div className="mt-1 text-xs text-ink-3">{subtitle}</div>}
                </div>
              </div>
            );
          })()
        ) : (
          <div className="flex flex-col gap-3">
            {groups.map(group => {
              const isCollapsed = collapsedGroups.has(group.assignmentId);
              const page = instructionPages[group.assignmentId];
              // A team assignment's repos carry a team, not a student — the
              // column says which this group's rows actually are.
              const ownerLabel = group.rows.some(r => r.git_repo?.team) ? 'Team' : 'Student';
              const groupColumns = buildColumns(ownerLabel);
              return (
                <div key={group.assignmentId}>
                  {/* Group header: borrows the Modules page's module-card
                      header (chevron + title + count), so an assignment
                      group collapses the same way a module card does. No box
                      of its own — a border around every group inside the
                      section's own border read as a border within a border,
                      so a plain rule under the title (only while expanded)
                      is the only divider here. */}
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => toggleGroup(group.assignmentId)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') toggleGroup(group.assignmentId);
                    }}
                    className="flex items-baseline gap-2 py-3 cursor-pointer select-none"
                  >
                    <span className="self-center text-ink-3">
                      {isCollapsed ? <IconChevronRight size={18} /> : <IconChevronDown size={18} />}
                    </span>
                    {page && classSlug ? (
                      <Link
                        to={`/${rolePrefix}/${classSlug}/pages/${page.id}`}
                        onClick={e => e.stopPropagation()}
                        className="min-w-0 flex-1 truncate font-semibold text-ink-1 hover:underline"
                      >
                        {group.title}
                      </Link>
                    ) : (
                      <span className="min-w-0 flex-1 truncate font-semibold text-ink-1">
                        {group.title}
                      </span>
                    )}
                    <span className="text-xs text-ink-3 whitespace-nowrap">
                      {group.deadline
                        ? `Grading due ${dayjs(group.deadline).format('MMM D, h:mm A')}`
                        : 'No grading deadline'}
                    </span>
                  </div>
                  {!isCollapsed && (
                    // Tabbed in under the header's chevron + title, so the
                    // rows read as living under the group — native antd row
                    // borders left as-is, same as the Repositories table.
                    <div className="pl-9 sm:pl-10 pr-4 sm:pr-5 pt-3 pb-3 overflow-x-auto">
                      <Table
                        columns={groupColumns}
                        dataSource={group.rows}
                        rowKey="id"
                        rowHoverable={false}
                        size="middle"
                        // Fixed per-column widths (every column above sets
                        // one) plus a fixed layout, so a group's columns line
                        // up with every other group's and stay put switching
                        // tabs — 'max-content' let each table's own content
                        // re-size its columns independently. No tableLayout
                        // or width cap: the table fills its container, and
                        // the browser's own table layout spreads any extra
                        // width proportionally across the columns instead of
                        // leaving it as blank space on the right. scroll.x is
                        // a floor, not a width — a container narrower than
                        // it still shrinks the table below that floor via
                        // horizontal scroll (and this div's overflow-x-auto
                        // as a second line of defense), rather than spilling
                        // past the card and off the window.
                        scroll={{ x: scrollX }}
                        pagination={false}
                        expandable={expandableConfig}
                        onRow={record =>
                          fadingIds.has(record.id)
                            ? {
                                style: {
                                  opacity: 0,
                                  transition: `opacity ${FADE_DURATION_MS}ms ease`,
                                  transitionDelay: `${FADE_LINGER_MS}ms`,
                                },
                              }
                            : {}
                        }
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};

export default RepositoryAssignmentsTable;
