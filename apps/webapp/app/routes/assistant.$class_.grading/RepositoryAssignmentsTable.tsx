import { Switch, Table, Skeleton, Alert, Popover, Checkbox, Tooltip } from 'antd';
import { useGitWeb } from '~/hooks/useGitWeb';
import { useLocation, useParams, useNavigate } from 'react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { useGlobalFetcher, useProportionalTableContainer } from '~/hooks';
import type { ColumnsType } from 'antd/es/table';
import { proportionalColumnWidths, proportionalTableMinWidth } from '~/utils/proportionalColumns';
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
  IconUserCircle,
} from '@tabler/icons-react';
import { IconChartBar } from '~/components/ui/display/tablerIcons';
import { Avatar, Button } from '@classmoji/ui-components';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import { CenteredCell } from '~/components/ui/display/CenteredCell';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';
import { withNavFrom } from '~/utils/navFrom';
import {
  IssueFeedbackIcon,
  SubmissionFeedbackButton,
} from '~/components/features/assignments/SubmissionFeedback';
import { CourseworkStatusPill } from '~/components/features/assignments/CourseworkTags';
import type { StaffFeedbackView } from '~/utils/submissionFeedback';
import {
  GitHubStatsPanel,
  hasAnomalies,
  type GitHubStatsSnapshot,
  type EligibleStudent,
} from '~/components/features/analytics';
import dayjs from 'dayjs';
import { applyLatePenalty, calculateNumericGrade, gradeToEmoji } from '@classmoji/utils';
import useStore from '~/store';
import { EmojiGrader, SearchInput, UserThumbnailView, PageTitle } from '~/components';
import GradeBadges from '~/components/features/grading/GradeBadges';
import { CountedEmoji, LateChip, LateWaivedChip } from '~/components/features/quiz/QuizGradeEmoji';
import { LateShieldButton } from '~/components/ui/buttons/LateOverrideButton';
import GradingStatsRow, { type ClassGradeSummary } from './GradingStatsRow';
import GradingStatsDrawer from './GradingStatsDrawer';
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
  feedback_place?: string | null;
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
  /** Tells whether this repo has ever had a snapshot computed, without the full commits/contributors payload the analytics endpoint returns. */
  analytics_snapshot?: {
    total_commits: number;
    last_commit_at: string | Date | null;
    fetched_at: string | Date;
  } | null;
  staff_feedback?: StaffFeedbackView | null;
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
  /** Points docked per hour late, shown beside a grade when the penalty applies. */
  latePenaltyPointsPerHour: number;
  gradingProgress: GradingProgressItem[];
  assignmentHealth: AssignmentHealthRow[];
  taOpsRows: TaOpsRow[];
  classGradeSummary: ClassGradeSummary | null;
  lateSubmissionsPercent: number;
  lateRepoAssignments: number;
  /** Empty for an assistant, who gets the read-only name (or dash) instead of the picker. */
  graderPool: EligibleGrader[];
  /** Same mutation rule as the per-assignment roster: a LOCKED/UNPUBLISHED classroom is read-only for non-owners, and View as never writes. */
  canWriteFeedback?: boolean;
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

// Submitted and Graded sit right after Needs attention and Ungraded respectively — the spots they held in this page's original tab strip.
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

/** "See distribution" (the grade popover trigger)'s own "text, not a box" style. */
const smallTextActionClass =
  'text-xs font-medium text-ink-1 hover:underline underline-offset-2 cursor-pointer';
// A row dropped by the active tab's filter lingers then fades, instead of
// vanishing the instant the data refetches.
const FADE_LINGER_MS = 1000;
const FADE_DURATION_MS = 800;

type GradingColumnKey = 'student' | 'repository' | 'issue' | 'status' | 'grades' | 'graders';

/** Each column's rough weight — bigger content need, bigger share. Same
 * weights as SubmissionsTable's (the per-assignment grading page), minus its
 * Delete column, which this read-mostly queue doesn't have: Student is the
 * sticky first column and the anchor against every small/content column
 * (~2x Grades, Issue, Status, Graders), but sits just under Repository on
 * purpose — repo names run longer than people's names. Shared across every
 * group's own `<Table>` (one per assignment) — computed once here, not per
 * group; see `proportionalColumnWidths`. */
const GRADING_COLUMN_WEIGHTS: Record<GradingColumnKey, number> = {
  student: 1.8,
  repository: 2.0,
  issue: 0.65,
  status: 1.2,
  grades: 0.8,
  graders: 1.2,
};
const GRADING_COLUMN_WIDTHS = proportionalColumnWidths<GradingColumnKey>(GRADING_COLUMN_WEIGHTS);
/** Each column's realistic minimum, in px. */
const GRADING_COLUMN_MINS: Partial<Record<GradingColumnKey, number>> = {
  student: 140,
  repository: 160,
  issue: 70,
  status: 125,
  grades: 90,
  graders: 130,
};
const GRADING_TABLE_MIN_WIDTH = proportionalTableMinWidth(
  GRADING_COLUMN_WEIGHTS,
  GRADING_COLUMN_MINS
);
/** No floor override: same as SubmissionsTable, Student keeps its usual
 * share even once a group's table is at its floor. `useProportionalTableContainer`
 * still needs a `collapsedWidths` set, so this is just `GRADING_COLUMN_WIDTHS`
 * again rather than a second, different weight set. */
const GRADING_COLUMN_WIDTHS_AT_FLOOR = GRADING_COLUMN_WIDTHS;

interface GroupTableProps {
  columns: ColumnsType<RepoAssignment>;
  dataSource: RepoAssignment[];
  expandableConfig: Parameters<typeof Table<RepoAssignment>>[0]['expandable'];
  onRow: (record: RepoAssignment) => { style?: CSSProperties };
}

/**
 * One assignment group's own `<Table>` — each group renders separately (so
 * it can collapse on its own and scroll on its own), but all of them share
 * the SAME weight-derived widths (`GRADING_COLUMN_WIDTHS`, computed once
 * above, not per group): `useProportionalTableContainer` only wires up this
 * one instance's own container ref, floor check and scroll shadow.
 */
const GroupTable = ({ columns, dataSource, expandableConfig, onRow }: GroupTableProps) => {
  const { columnWidths, containerProps, overlayProps } =
    useProportionalTableContainer<GradingColumnKey>({
      normalWidths: GRADING_COLUMN_WIDTHS,
      collapsedWidths: GRADING_COLUMN_WIDTHS_AT_FLOOR,
      minWidth: GRADING_TABLE_MIN_WIDTH,
      stickyKey: 'student',
    });
  const widthedColumns = useMemo(
    () =>
      columns.map(col => ({
        ...col,
        width: columnWidths[col.key as GradingColumnKey],
      })),
    [columns, columnWidths]
  );

  return (
    // align-middle centers CenteredCell's main+caption block. The analytics
    // row's own td stays at zero padding (see SubmissionsTable's identical
    // fix) — !py-3's generated selector outranks the plain
    // `.analytics-expanded-row > td { padding: 0 !important }` rule in
    // global.css by specificity.
    <div
      {...containerProps}
      className={`pl-9 sm:pl-10 pr-4 sm:pr-5 pt-3 pb-3 ${containerProps.className} [&_.ant-table-tbody_td]:!align-middle [&_.ant-table-tbody_td]:!py-3 [&_.ant-table-tbody_.analytics-expanded-row_td]:!p-0`}
    >
      <Table<RepoAssignment>
        columns={widthedColumns}
        dataSource={dataSource}
        rowKey="id"
        rowHoverable={false}
        size="middle"
        tableLayout="fixed"
        pagination={false}
        expandable={expandableConfig}
        onRow={onRow}
      />
      <div {...overlayProps} />
    </div>
  );
};

const RepositoryAssignmentsTable = ({
  allRepositoryAssignments,
  repositoryAssignments,
  emojiMappings,
  latePenaltyPointsPerHour,
  gradingProgress,
  assignmentHealth,
  taOpsRows,
  classGradeSummary,
  lateSubmissionsPercent,
  lateRepoAssignments,
  graderPool,
  canWriteFeedback = false,
}: RepositoryAssignmentsTableProps) => {
  const web = useGitWeb();
  const { classroom, role } = useStore();
  const { fetcher, notify } = useGlobalFetcher();
  const [statsDrawerOpen, setStatsDrawerOpen] = useState(false);
  // Reassigning graders is an owner/teacher call; an assistant gets the plain name (or dash) instead.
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

  // An owner is rarely a grader themselves, so "My assigned only" would most often start on an empty queue.
  const [showMyAssignments, setShowMyAssignments] = useState(() => role !== 'OWNER');
  const [active, setActive] = useState<TabKey>('overview');
  const [query, setQuery] = useState('');
  // Rows mid-fade: still rendered via onRow style below, see FADE_LINGER_MS.
  const [fadingIds, setFadingIds] = useState<Set<string>>(new Set());
  const prevFilteredRef = useRef<RepoAssignment[] | null>(null);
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
  const navigate = useNavigate();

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

  // A row stays in `mountedIds` once opened, so later toggles are a CSS class change on an existing element and can transition closed instead of vanishing. `openIds` is the visible on/off state.
  const [mountedIds, setMountedIds] = useState<Set<string>>(new Set());
  const [openIds, setOpenIds] = useState<Set<string>>(new Set());
  const [analyticsCache, setAnalyticsCache] = useState<Record<string, CacheEntry>>({});
  // Empty = every group shown, same as a module card on the Modules page starting expanded.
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

  // Quietly prefetch only rows that already have a snapshot — a row with none has nothing to flag yet. Staggered so a big classroom doesn't fire them all at once. `fetchStartedRef` is kept separate from `analyticsCache` so a rerun of this effect never re-queues a fetch already in flight.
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
          // Row stays mounted; dropping `is-open` just plays the slide-closed transition.
          const next = new Set(prev);
          next.delete(repoAssignmentId);
          return next;
        }
        void loadAnalytics(repoAssignmentId);
        setMountedIds(ids =>
          ids.has(repoAssignmentId) ? ids : new Set(ids).add(repoAssignmentId)
        );
        // A row mounts closed; opening it in the same tick would skip the transition (no prior painted state to animate from), so flip it open a frame later.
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

  // Marks a dropped row as fading synchronously during render, not in an effect — an effect commits one frame too late and the row flashes gone first. Switching tabs or filters resets the baseline instead of fading.
  if (prevFilteredRef.current !== filtered) {
    prevFilteredRef.current = filtered;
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
      if (fadingIds.size > 0) setFadingIds(new Set());
      prevFilteredIdsRef.current = currentIds;
    } else {
      const prevIds = prevFilteredIdsRef.current;
      if (prevIds) {
        const dropped = [...prevIds].filter(
          id => !currentIds.has(id) && !fadeTimeoutsRef.current.has(id)
        );
        if (dropped.length > 0) {
          setFadingIds(prev => {
            const next = new Set(prev);
            for (const id of dropped) next.add(id);
            return next;
          });
        }
      }
      // Keeps still-fading ids too, or a completed fade would look "dropped" again and fade a second time.
      prevFilteredIdsRef.current = new Set([...currentIds, ...fadeTimeoutsRef.current.keys()]);
    }
  }

  useEffect(() => {
    for (const id of fadingIds) {
      if (fadeTimeoutsRef.current.has(id)) continue;
      const timeout = setTimeout(() => {
        setFadingIds(prev => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        fadeTimeoutsRef.current.delete(id);
        prevFilteredIdsRef.current?.delete(id);
      }, FADE_LINGER_MS + FADE_DURATION_MS);
      fadeTimeoutsRef.current.set(id, timeout);
    }
  }, [fadingIds]);

  // Filtered from `queried`, not appended after `filtered`, so a fading row keeps its original index — moving it would remount its DOM node and kill the CSS transition.
  const displayedRows = useMemo(() => {
    if (fadingIds.size === 0) return filtered;
    const filteredIds = new Set(filtered.map(r => r.id));
    return queried.filter(r => filteredIds.has(r.id) || fadingIds.has(r.id));
  }, [filtered, fadingIds, queried]);

  // Grouped by assignment in first-seen order (the service's own order).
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
          deadline: row.assignment.grader_deadline,
          rows: [row],
        });
    }
    return [...byAssignment.values()];
  }, [displayedRows]);

  useEffect(() => {
    // When switching data sources, reset page implicitly via key (Table handles this)
  }, [showMyAssignments]);

  // Built per group: the owner label (Student/Team) depends on that assignment's own repo type.
  const buildColumns = (ownerLabel: string): ColumnsType<RepoAssignment> => [
    {
      title: ownerLabel,
      dataIndex: ['git_repo'],
      key: 'student',
      ellipsis: true,
      render: (repo: RepositoryInfo | null | undefined) => {
        const user = resolveOwner(repo);
        return (
          <div data-testid="grading-owner-cell">
            <CenteredCell main={<UserThumbnailView user={user} truncate />} />
          </div>
        );
      },
    },
    {
      title: web.terms.Repo,
      dataIndex: ['git_repo', 'repository', 'title'],
      key: 'repository',
      render: (_: unknown, record: RepoAssignment) => {
        const isAnalyticsOpen = openIds.has(record.id);
        // Reflects what's already loaded this session, not a proactive check of every row.
        const cacheEntry = analyticsCache[record.id];
        const flagged =
          cacheEntry?.status === 'ready' && cacheEntry.data.snapshot
            ? hasAnomalies(cacheEntry.data.snapshot, cacheEntry.data.deadline)
            : false;
        const main = (
          // Opens the actual repo, not the repository template.
          <a
            href={web.repo(record.git_repo.name)}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1.5 min-w-0 max-w-full text-ink-1 hover:underline underline-offset-2"
          >
            {web.isGitLab ? (
              <GitlabLogo size={14} className="shrink-0" />
            ) : (
              <IconBrandGithub size={14} className="shrink-0 text-gray-900 dark:text-gray-100" />
            )}
            <span className="truncate">{record.git_repo.name}</span>
          </a>
        );
        const extra = classSlug && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-expanded={isAnalyticsOpen}
              onClick={event => {
                event.stopPropagation();
                toggleAnalytics(record.id);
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
                {/* Same orange as the Late tag. */}
                <span className="text-[#D46B08]">
                  <IconAlertTriangle size={14} />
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
      title: 'Issue',
      key: 'issue',
      render: (_: unknown, record: RepoAssignment) => (
        <CenteredCell
          main={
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
            )
          }
        />
      ),
    },
    {
      // Same submitted/not submitted pill a student sees on their own
      // Assignments table (CourseworkStatusPill) — the Late pill and waive
      // button only join it once the submission is actually late, instead
      // of each state getting its own column.
      title: 'Submitted',
      key: 'status',
      render: (_: unknown, record: RepoAssignment) => {
        const isClosed = record.status === 'CLOSED';
        const isPushMode = record.assignment.submission_mode === 'REPO';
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
        const lateHours = record.num_late_hours ?? 0;
        const extensionHours = record.extension_hours ?? 0;
        const hasLateHours = lateHours > 0;
        const isLateOverride = Boolean(record.is_late_override);
        const isLate = hasLateHours && !isLateOverride;
        const isExcused = hasLateHours && isLateOverride;
        const main = (
          <div className="flex flex-col gap-1">
            <Tooltip title={tip}>
              <CourseworkStatusPill status={isClosed ? 'SUBMITTED' : 'NOT_SUBMITTED'} />
            </Tooltip>
            {/* On its own line, so a row with nothing late doesn't carry the
                empty space this cluster would otherwise leave beside the
                pill. Unsubmitted shows the pill alone: num_late_hours counts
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
                  body={value => ({ git_repo_assignment_id: record.id, is_late_override: value })}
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
      key: 'grades',
      dataIndex: ['grades'],
      render: (grades: GradeEntry[], record: RepoAssignment) => {
        const grader = {
          id: record.id,
          assignment_id: record.assignment_id,
          studentId: record.git_repo.student_id ?? undefined,
          grades: record.grades,
          repository: record.git_repo,
        };
        const isGraded = Boolean(grades && grades.length > 0);
        const hasLateHours = (record.num_late_hours ?? 0) > 0;
        const isExcused = Boolean(record.is_late_override);
        // Counts against the grade only while not waived — same condition the Late column's shield button reads.
        const finalGrade =
          hasLateHours && !isExcused && isGraded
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
        const countedEmoji =
          finalGrade !== null
            ? gradeToEmoji(finalGrade, emojiMappings as Record<string, number>)
            : null;
        const owner = resolveOwner(record.git_repo);
        const name = owner?.name || owner?.login || record.git_repo.name;
        // Same In Classmoji/on-the-issue split as the per-assignment roster's
        // Grade column: an icon only, beside the grade, no second column.
        const feedback =
          record.assignment.feedback_place === 'IN_APP' && record.staff_feedback ? (
            <SubmissionFeedbackButton
              submissionId={record.id}
              name={name}
              feedback={record.staff_feedback}
              editable={canWriteFeedback}
            />
          ) : record.assignment.feedback_place === 'ISSUE' &&
            record.provider_issue_number != null ? (
            <IssueFeedbackIcon
              href={web.issue(record.git_repo.name, record.provider_issue_number)}
              ariaLabel={`Feedback on ${web.terms.issue} #${record.provider_issue_number}`}
            />
          ) : null;
        // Graded: the badges themselves are the re-grade trigger.
        const main = (
          <div className="flex items-center gap-1">
            <div className="flex items-center gap-1.5">
              {!isGraded ? (
                <EmojiGrader
                  repositoryAssignment={grader}
                  emojiMappings={emojiMappings as Record<string, unknown>}
                />
              ) : (
                <GradeBadges
                  grades={grades}
                  emojiMappings={emojiMappings as Record<string, unknown>}
                  showGraderTooltip={false}
                  repositoryAssignment={grader}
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
    {
      title: 'Grader',
      key: 'graders',
      render: (_: unknown, record: RepoAssignment) => {
        const deadline = record.assignment.grader_deadline;
        const isOverdue = Boolean(deadline) && dayjs().isAfter(dayjs(deadline));
        const isGraded = (record.grades?.length ?? 0) > 0;
        const overdueIcon = isOverdue && !isGraded && (
          <Tooltip title="Grading overdue">
            <IconAlertTriangle size={14} className="text-red-600 shrink-0" />
          </Tooltip>
        );
        const assigned = record.graders ?? [];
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

        // Keeps a grader listed and checked even once they've left the grader pool, so they can still be unassigned.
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
          // Same spacing/divider rule as the repository page's grader picker.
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
                  onChange={e => graderHandler(record, c.id, e.target.checked ? 'ADD' : 'REMOVE')}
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
  ];

  // expandedRowKeys is shared mountedIds, so each group's table only expands its own matching rows.
  const expandableConfig = {
    expandedRowKeys: [...mountedIds],
    showExpandColumn: false,
    // Border lives on this class directly, not a `:has()` match on the slide div — `:has()`'s relational style recalc can lag a frame behind, flashing antd's default border as the slide starts opening.
    expandedRowClassName: (record: RepoAssignment) =>
      `analytics-expanded-row${openIds.has(record.id) ? ' is-open' : ''}`,
    expandedRowRender: (record: RepoAssignment) => {
      const entry = analyticsCache[record.id];
      const isOpen = openIds.has(record.id);
      return (
        <div className={`analytics-slide${isOpen ? ' is-open' : ''}`}>
          <div>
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
      <div className="flex items-center justify-between gap-3 mt-2 mb-4 sm:min-h-8">
        <PageTitle className="shrink-0">Grading</PageTitle>
        {(role === 'OWNER' || role === 'TEACHER') && (
          <Button onClick={() => setStatsDrawerOpen(true)}>
            <IconChartBar size={15} />
            View all stats
          </Button>
        )}
      </div>

      {/* An assistant's own grading queue stays just the queue, same as the dashboard not existing for them. */}
      {(role === 'OWNER' || role === 'TEACHER') && (
        <>
          <div className="mb-4">
            <GradingStatsRow
              gradingProgress={gradingProgress}
              assignmentHealth={assignmentHealth}
              classGradeSummary={classGradeSummary}
              lateSubmissionsPercent={lateSubmissionsPercent}
              lateRepoAssignments={lateRepoAssignments}
            />
          </div>
          <GradingStatsDrawer
            open={statsDrawerOpen}
            onClose={() => setStatsDrawerOpen(false)}
            gradingProgress={gradingProgress}
            assignmentHealth={assignmentHealth}
            taOpsRows={taOpsRows}
          />
        </>
      )}

      {/* flex-wrap-reverse, not flex-wrap: once both halves no longer fit one line, search stays on top and the filter tabs wrap beneath it. */}
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap-reverse">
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

        <SearchInput
          query={query}
          setQuery={setQuery}
          placeholder="Search by name or login..."
          className=""
          width="18rem"
        />
      </div>

      <section className="rounded-2xl bg-panel border border-line p-4 sm:p-5 min-h-[calc(100vh-10rem)] flex flex-col">
        <div className="flex items-center justify-between gap-3 mb-3">
          <p className="text-xs text-ink-3">{tabDescriptions[active]}</p>
          {/* showMyAssignments is parent state, not scoped to a tab, so it keeps its value across tab switches despite rendering inside the per-tab card. */}
          <label className="flex items-center gap-2 text-xs text-ink-2 cursor-pointer whitespace-nowrap">
            <Switch
              size="small"
              onChange={value => setShowMyAssignments(value)}
              checked={showMyAssignments}
            />
            My assigned only
          </label>
        </div>
        {displayedRows.length === 0 ? (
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
              // A team assignment's repos carry a team, not a student — the
              // column says which this group's rows actually are.
              const ownerLabel = group.rows.some(r => r.git_repo?.team) ? 'Team' : 'Student';
              const groupColumns = buildColumns(ownerLabel);
              return (
                <div key={group.assignmentId}>
                  {/* Borrows the Modules page's module-card header style. No box of its own — a border per group inside the section's own border would read as a border within a border. */}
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
                    {/* Plain text, not a link: this row's own click already
                        toggles the group, so the title can't double as a
                        navigation target. The View action carries that
                        instead. */}
                    <span className="min-w-0 flex-1 truncate font-semibold text-ink-1">
                      {group.title}
                    </span>
                    {classSlug && (
                      <>
                        <div
                          className="shrink-0 self-center"
                          onClick={e => e.stopPropagation()}
                          onKeyDown={e => e.stopPropagation()}
                        >
                          <TableActionButtons
                            onView={() =>
                              navigate(
                                withNavFrom(
                                  `/${rolePrefix}/${classSlug}/assignments/${group.assignmentId}`,
                                  'grading'
                                )
                              )
                            }
                          />
                        </div>
                        <span className="text-ink-3">·</span>
                      </>
                    )}
                    <span className="text-xs text-ink-3 whitespace-nowrap">
                      {group.deadline
                        ? `Grading due ${dayjs(group.deadline).format('MMM D, h:mm A')}`
                        : 'No grading deadline'}
                    </span>
                  </div>
                  {!isCollapsed && (
                    <GroupTable
                      columns={groupColumns}
                      dataSource={group.rows}
                      expandableConfig={expandableConfig}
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
