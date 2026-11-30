import { Switch, Table, Tooltip, Skeleton, Alert } from 'antd';
import { useGitContext, useGitWeb } from '~/hooks/useGitWeb';
import { Link, useLocation, useParams } from 'react-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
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
} from '@tabler/icons-react';
import { IconChartBar } from '~/components/ui/display/tablerIcons';
import {
  GitHubStatsPanel,
  CommitCount,
  type CommitCountSnapshot,
  type GitHubStatsSnapshot,
  type EligibleStudent,
} from '~/components/features/analytics';
import { openRepositoryAssignmentInGithub } from '~/utils/helpers.client';
import dayjs from 'dayjs';
import useStore from '~/store';
import {
  EmojiGrader,
  UserThumbnailView,
  SearchInput,
  Countdown,
  TableActionButtons,
  Emoji,
} from '~/components';
import GradeBadges from '~/components/features/grading/GradeBadges';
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
}

interface StudentOrTeam {
  name?: string | null;
  login?: string | null;
  slug?: string | null;
  avatar_url?: string | null;
}

interface RepositoryInfo {
  name: string;
  student?: StudentOrTeam | null;
  team?: StudentOrTeam | null;
  student_id?: string | null;
  repository: { title: string };
}

interface RepoAssignment {
  id: string;
  status: string;
  assignment_id: string;
  assignment: AssignmentInfo;
  grades: GradeEntry[];
  git_repo: RepositoryInfo;
  provider_issue_number?: number | null;
  analytics_snapshot?: CommitCountSnapshot | null;
}

interface ModuleItem {
  title: string;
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
  repositories: ModuleItem[];
  emojiMappings:
    | Record<string, number>
    | { emoji: string; grade: number; [key: string]: unknown }[];
  /** Each assignment's first linked page, keyed by assignment id. */
  instructionPages?: Record<string, { id: string; title: string }>;
  /** The owner dashboard's own Grading progress / Assignment Health / TA
   * Operations data. */
  gradingProgress: GradingProgressItem[];
  assignmentHealth: AssignmentHealthRow[];
  taOpsRows: TaOpsRow[];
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

type TabKey = 'overview' | 'submitted' | 'unsubmitted' | 'ungraded' | 'graded' | 'overdue' | 'all';

const TAB_ORDER: { key: TabKey; label: string }[] = [
  { key: 'overview', label: 'Needs attention' },
  { key: 'submitted', label: 'Submitted' },
  { key: 'unsubmitted', label: 'Unsubmitted' },
  { key: 'ungraded', label: 'Needs grading' },
  { key: 'graded', label: 'Graded' },
  { key: 'overdue', label: 'Overdue' },
  { key: 'all', label: 'All' },
];

/** What each tab actually filters on, shown above its first group. */
const tabDescriptions: Record<TabKey, string> = {
  overview: "Submitted work that's still ungraded, plus anything ungraded past its grading deadline.",
  submitted: "Everything students have turned in, whether or not it's graded yet.",
  unsubmitted: "Work students haven't turned in yet.",
  ungraded: 'Everything with no grade yet — submitted or not.',
  graded: 'Work that already has a grade.',
  overdue: 'Ungraded work past its grading deadline — submitted or not.',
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
  unsubmitted: {
    icon: IconFileDescription,
    title: 'All assignments submitted',
    subtitle: 'No outstanding work from students.',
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
  overdue: {
    icon: IconClockExclamation,
    title: 'No overdue grading',
    subtitle: "You're on time with every deadline.",
  },
  all: {
    icon: IconListDetails,
    title: 'No assignments yet',
    subtitle: 'Nothing to show for this classroom.',
  },
};

const RepositoryAssignmentsTable = ({
  allRepositoryAssignments,
  repositoryAssignments,
  repositories,
  emojiMappings,
  instructionPages = {},
  gradingProgress,
  assignmentHealth,
  taOpsRows,
}: RepositoryAssignmentsTableProps) => {
  const gitCtx = useGitContext();
  const web = useGitWeb();
  const { classroom, role } = useStore();
  const [userQuery, setUserQuery] = useState('');
  // An owner is rarely a grader themselves, so "My assigned only" would most
  // often start on an empty queue; teachers and assistants, who this screen
  // was built for, keep the narrower default.
  const [showMyAssignments, setShowMyAssignments] = useState(() => role !== 'OWNER');
  const [active, setActive] = useState<TabKey>('overview');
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

  const [expandedKeys, setExpandedKeys] = useState<string[]>([]);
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

  const toggleAnalytics = useCallback(
    (repoAssignmentId: string) => {
      setExpandedKeys(prev => {
        const isOpen = prev.includes(repoAssignmentId);
        if (!isOpen) void loadAnalytics(repoAssignmentId);
        return isOpen ? prev.filter(k => k !== repoAssignmentId) : [...prev, repoAssignmentId];
      });
    },
    [loadAnalytics]
  );

  const base = showMyAssignments ? repositoryAssignments : allRepositoryAssignments;
  const searched = useMemo(() => {
    if (!userQuery.trim()) return base;
    const q = userQuery.toLowerCase();
    return base.filter(a => {
      const student = a.git_repo?.student;
      const team = a.git_repo?.team;
      return (
        student?.name?.toLowerCase().includes(q) ||
        student?.login?.toLowerCase().includes(q) ||
        team?.name?.toLowerCase().includes(q) ||
        team?.slug?.toLowerCase().includes(q)
      );
    });
  }, [base, userQuery]);

  const counts = useMemo(() => {
    const submitted = searched.filter(a => a.status === 'CLOSED');
    const unsubmitted = searched.filter(a => a.status === 'OPEN');
    const graded = searched.filter(a => a.grades?.length > 0);
    const ungraded = searched.filter(a => !a.grades || a.grades.length === 0);
    const overdue = searched.filter(
      a =>
        dayjs().isAfter(dayjs(a.assignment.grader_deadline)) && (!a.grades || a.grades.length === 0)
    );
    const overview = searched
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
      unsubmitted: unsubmitted.length,
      ungraded: ungraded.length,
      graded: graded.length,
      overdue: overdue.length,
      all: searched.length,
    };
  }, [searched]);

  const filtered = useMemo(() => {
    switch (active) {
      case 'submitted':
        return searched.filter(a => a.status === 'CLOSED');
      case 'unsubmitted':
        return searched.filter(a => a.status === 'OPEN');
      case 'graded':
        return searched.filter(a => a.grades?.length > 0);
      case 'ungraded':
        return searched.filter(a => !a.grades || a.grades.length === 0);
      case 'overdue':
        return searched.filter(
          a =>
            dayjs().isAfter(dayjs(a.assignment.grader_deadline)) &&
            (!a.grades || a.grades.length === 0)
        );
      case 'all':
        return searched;
      case 'overview':
      default:
        return searched
          .filter(
            a =>
              (a.status === 'CLOSED' && (!a.grades || a.grades.length === 0)) ||
              (dayjs().isAfter(dayjs(a.assignment.grader_deadline)) &&
                (!a.grades || a.grades.length === 0))
          )
          .slice(0, 10);
    }
  }, [active, searched]);

  // The active tab's rows, grouped by assignment in their first-seen order
  // (the service's own order), each group collapsible on its own.
  const groups = useMemo(() => {
    const byAssignment = new Map<string, { assignmentId: string; title: string; rows: RepoAssignment[] }>();
    for (const row of filtered) {
      const existing = byAssignment.get(row.assignment_id);
      if (existing) existing.rows.push(row);
      else byAssignment.set(row.assignment_id, {
        assignmentId: row.assignment_id,
        title: row.assignment.title,
        rows: [row],
      });
    }
    return [...byAssignment.values()];
  }, [filtered]);

  useEffect(() => {
    // When switching data sources, reset page implicitly via key (Table handles this)
  }, [showMyAssignments]);

  // The classroom's own grade emojis drive the Grade filter. The prop is either
  // a { emoji: grade } record or the full mapping rows, depending on the loader.
  const gradeEmojiKeys = useMemo(
    () =>
      Array.isArray(emojiMappings)
        ? emojiMappings.map(m => m.emoji)
        : Object.keys(emojiMappings ?? {}),
    [emojiMappings]
  );

  const columns = [
    {
      title: 'Owner',
      dataIndex: ['git_repo'],
      key: 'student',
      width: 220,
      ellipsis: true,
      render: (repo: RepositoryInfo | null | undefined) => {
        const user = resolveOwner(repo);
        return (
          <span data-testid="grading-owner-cell">
            <UserThumbnailView user={user} />
          </span>
        );
      },
    },
    {
      title: web.terms.Repo,
      dataIndex: ['git_repo', 'repository', 'title'],
      key: 'repository',
      width: 150,
      ellipsis: true,
      filters:
        active === 'all'
          ? repositories.map(({ title }: ModuleItem) => ({ text: title, value: title }))
          : undefined,
      onFilter: (value: React.Key | boolean, record: RepoAssignment) =>
        record.git_repo.repository.title === value,
    },
    {
      title: 'Commits',
      key: 'commits',
      align: 'right' as const,
      width: 100,
      sorter: (a: RepoAssignment, b: RepoAssignment) =>
        (a.analytics_snapshot?.total_commits ?? -1) - (b.analytics_snapshot?.total_commits ?? -1),
      render: (_: unknown, record: RepoAssignment) =>
        record.analytics_snapshot?.total_commits === null ||
        record.analytics_snapshot?.total_commits === undefined ? (
          <span className="text-ink-3">—</span>
        ) : (
          <CommitCount snapshot={record.analytics_snapshot} size="lg" />
        ),
    },
    {
      title: 'Grade',
      key: 'grades',
      dataIndex: ['grades'],
      width: 150,
      filters:
        active === 'all'
          ? [
              ...gradeEmojiKeys.map(key => ({
                text: <Emoji emoji={key} fontSize={16} />,
                value: key,
              })),
              { text: 'No Grade', value: 'NO_GRADE' },
            ]
          : undefined,
      onFilter: (value: React.Key | boolean, record: RepoAssignment) => {
        if (value === 'NO_GRADE') return !record.grades.length;
        return record.grades.some((grade: GradeEntry) => grade.emoji === value);
      },
      render: (grades: GradeEntry[]) => (
        <GradeBadges grades={grades} emojiMappings={emojiMappings as Record<string, unknown>} />
      ),
    },
    {
      title: 'Status',
      dataIndex: ['status'],
      key: 'status',
      width: 130,
      filters:
        active === 'all'
          ? [
              { text: 'Not submitted', value: 'OPEN' },
              { text: 'Submitted', value: 'CLOSED' },
            ]
          : undefined,
      onFilter: (value: React.Key | boolean, record: RepoAssignment) => record.status === value,
      render: (status: string) => {
        const isClosed = status === 'CLOSED';
        const className = isClosed
          ? 'bg-[#619462]/15 text-[#3f6a40] dark:bg-[#619462]/20 dark:text-[#9BC39C]'
          : 'bg-[#D4A289]/15 text-[#8a5b3a] dark:bg-[#D4A289]/20 dark:text-[#E8C4AC]';
        return (
          <span
            className={`inline-flex items-center text-xs font-semibold px-2 py-0.5 rounded-full ${className}`}
          >
            {isClosed ? 'Submitted' : 'Not submitted'}
          </span>
        );
      },
    },
    {
      title: 'Grading Deadline',
      dataIndex: ['assignment', 'grader_deadline'],
      key: 'deadline',
      width: 190,
      render: (deadline: string, record: RepoAssignment) => {
        const isOverdue = dayjs().isAfter(dayjs(deadline));
        return (
          <div>
            <Countdown deadline={deadline} />
            {isOverdue && (!record.grades || record.grades.length === 0) && (
              <p className="pt-2 text-xs font-semibold text-red-600">Grading overdue</p>
            )}
          </div>
        );
      },
    },
    {
      title: 'Actions',
      key: 'actions',
      width: 260,
      render: (_: unknown, repoAssignment: RepoAssignment) => (
        <TableActionButtons
          onView={
            classroom?.git_organization?.login
              ? () => openRepositoryAssignmentInGithub(gitCtx, repoAssignment)
              : undefined
          }
        >
          <EmojiGrader
            repositoryAssignment={{
              id: repoAssignment.id,
              assignment_id: repoAssignment.assignment_id,
              studentId: repoAssignment.git_repo.student_id ?? undefined,
              grades: repoAssignment.grades,
              repository: repoAssignment.git_repo,
            }}
            emojiMappings={emojiMappings as Record<string, unknown>}
          />
          {classSlug
            ? (() => {
                const isOpen = expandedKeys.includes(repoAssignment.id);
                return (
                  <Tooltip title={isOpen ? 'Hide analytics' : 'Show analytics'}>
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      onClick={event => {
                        event.stopPropagation();
                        toggleAnalytics(repoAssignment.id);
                      }}
                      className={`inline-flex items-center justify-center h-7 w-7 rounded-md transition-all duration-200 ease-out ${
                        isOpen
                          ? 'bg-primary-50 text-primary-600 ring-1 ring-primary-200 dark:bg-primary-900/30 dark:text-primary-300 dark:ring-primary-800/60'
                          : 'text-gray-500 hover:text-primary-600 hover:bg-gray-100 dark:text-gray-400 dark:hover:text-primary-300 dark:hover:bg-neutral-800'
                      }`}
                    >
                      <span className="relative inline-block w-4 h-4">
                        <IconChartBar
                          size={16}
                          className={`absolute inset-0 transition-all duration-200 ease-out ${
                            isOpen
                              ? 'opacity-0 -rotate-90 scale-75'
                              : 'opacity-100 rotate-0 scale-100'
                          }`}
                        />
                        <IconChevronDown
                          size={16}
                          className={`absolute inset-0 transition-all duration-200 ease-out ${
                            isOpen
                              ? 'opacity-100 rotate-0 scale-100'
                              : 'opacity-0 rotate-90 scale-75'
                          }`}
                        />
                      </span>
                    </button>
                  </Tooltip>
                );
              })()
            : null}
        </TableActionButtons>
      ),
    },
  ];

  // Shared by every group's table: each row's expand toggle is keyed by its
  // own id, so it works the same whichever group's table renders it.
  const expandableConfig = {
    expandedRowKeys: expandedKeys,
    showExpandColumn: false,
    expandedRowClassName: () => 'analytics-expanded-row',
    expandedRowRender: (record: RepoAssignment) => {
      const entry = analyticsCache[record.id];
      return (
        <div className="px-1 py-2 animate-[fadeSlideIn_240ms_cubic-bezier(0.22,1,0.36,1)_both]">
          {!entry || entry.status === 'loading' ? (
            <div className="py-4">
              <Skeleton active paragraph={{ rows: 4 }} />
            </div>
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
              refreshing={Boolean(entry.refreshing)}
              onRefresh={() => refreshAnalytics(record.id)}
            />
          )}
        </div>
      );
    },
  };

  return (
    <div className="flex flex-col">
      <div className="mt-2 mb-4 sm:min-h-8">
        <h1 className="text-base font-semibold text-gray-600 dark:text-gray-400">Grading</h1>
      </div>

      <div className="mb-4">
        <GradingWidgetsRow
          gradingProgress={gradingProgress}
          assignmentHealth={assignmentHealth}
          taOpsRows={taOpsRows}
        />
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-end gap-3 mb-4">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300 whitespace-nowrap">
            <span className="font-medium">My assigned only</span>
            <Switch
              size="small"
              onChange={value => setShowMyAssignments(value)}
              checked={showMyAssignments}
            />
          </label>
          <SearchInput
            query={userQuery}
            setQuery={setUserQuery}
            placeholder="Search by name or login..."
            className="flex-1 min-w-0 sm:flex-initial sm:w-64"
          />
        </div>
      </div>

      <div className="flex -mb-px relative overflow-x-auto">
        {TAB_ORDER.map((tab, idx) => {
          const isActive = tab.key === active;
          const baseZ = TAB_ORDER.length - idx;
          const zStyle = { zIndex: isActive ? 10 : baseZ };
          const count = counts[tab.key];
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              data-testid={`grading-tab-${tab.key}`}
              aria-selected={isActive}
              data-active={isActive ? 'true' : 'false'}
              onClick={() => setActive(tab.key)}
              style={
                isActive
                  ? { ...zStyle, color: 'var(--accent)', borderTopColor: 'var(--accent)' }
                  : zStyle
              }
              className={`relative px-3 py-1.5 text-xs sm:px-4 sm:py-2 sm:text-sm font-medium rounded-t-2xl border whitespace-nowrap transition-colors ${
                idx > 0 ? '-ml-2' : ''
              } ${
                isActive
                  ? 'bg-panel border-line border-b-transparent'
                  : 'bg-nav-hover text-ink-3 border-line hover:text-gray-800 dark:hover:text-gray-200'
              }`}
            >
              {tab.label}
              <span
                className={`ml-2 text-xs tabular-nums ${isActive ? 'text-ink-3' : 'text-ink-4'}`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      <section className="rounded-2xl rounded-tl-none bg-panel border border-line p-4 sm:p-5 min-h-[calc(100vh-10rem)] flex flex-col">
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
                    className="flex items-center gap-2 py-3 cursor-pointer select-none"
                  >
                    <span className="text-ink-3">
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
                      {group.rows.length} submission{group.rows.length === 1 ? '' : 's'}
                    </span>
                  </div>
                  {!isCollapsed && (
                    // Tabbed in under the header's chevron + title, so the
                    // rows read as living under the group; the grid lines
                    // antd draws between rows are dropped too.
                    <div className="pl-9 sm:pl-10 pr-4 sm:pr-5 pt-3 pb-3 [&_.ant-table-thead_th]:!border-b-0 [&_.ant-table-tbody_td]:!border-b-0">
                      <Table
                        columns={columns}
                        dataSource={group.rows}
                        rowKey="id"
                        rowHoverable={false}
                        size="middle"
                        // Fixed per-column widths (every column above sets
                        // one) plus a fixed layout, so a group's columns line
                        // up with every other group's and stay put switching
                        // tabs — 'max-content' let each table's own content
                        // re-size its columns independently.
                        tableLayout="fixed"
                        scroll={{ x: 1200 }}
                        pagination={false}
                        expandable={expandableConfig}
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
