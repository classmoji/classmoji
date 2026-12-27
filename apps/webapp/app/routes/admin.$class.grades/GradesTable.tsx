import { studentsWithoutGit } from '@classmoji/utils';
import useStore from '~/store';
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { TestStudentTag } from '~/components/features/classroom/TestStudentTag';
import { ConfigProvider, Popover, Segmented, Select, Table, Tooltip } from 'antd';
import type { TableProps } from 'antd';
import { IconAdjustmentsHorizontal, IconDownload, IconGhost, IconSchool } from '@tabler/icons-react';
import SearchInput from '~/components/ui/inputs/SearchInput';
import { Link, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import dayjs from 'dayjs';
import { mean } from 'simple-statistics';
import { Pill, LetterGradePill } from '@classmoji/ui-components';

import { UserThumbnailView, DisclosureChevronButton, PageTitle } from '~/components';
import GradeSettings from './GradeSettings';
import FinalGradesControl from './FinalGradesControl';
import LetterOverrideCell from './LetterOverrideCell';
import StaffNoteButton from './StaffNoteButton';
import {
  calculateAssignmentGrade,
  calculateStudentFinalGrade,
  finalStudentGrade,
  gradedItemValue,
  memberPathKey,
  quizItemEmoji,
  quizPercentageEmoji,
} from '@classmoji/utils';
import type {
  GitRepo,
  GitRepoAssignment,
  GradedItem,
  LetterGradeMappingEntry,
  OrganizationSettings,
} from '@classmoji/utils';
import { useDarkMode } from '~/hooks';
import QuizGradeEmoji from '~/components/features/quiz/QuizGradeEmoji';
import Emoji from '~/components/ui/display/Emoji';
import {
  firstInColumn,
  freezeWalk,
  pendingByColumn,
  walkOrder,
  type SubmissionPanelOutletContext,
  type WalkCell,
  type WalkCellInput,
} from './gradingWalk';

/**
 * A gradebook row as it leaves the loader. A CLOSED shape on purpose: the
 * loader projects the User row down to this, and the contact fields are
 * present for an OWNER only.
 */
export interface Student {
  id: string;
  name: string | null;
  login: string | null;
  /** UserThumbnailView reads `avatar_url`; the User model calls it `image`. */
  avatar_url: string | null;
  git_repos: GitRepo[];
  /**
   * Quiz grade items: what each quiz assignment adds to the totals. An
   * assignment with no item (not open yet, before the deadline, or only an
   * unscored attempt) adds nothing.
   */
  quiz_items: GradedItem[];
  /**
   * The quiz assignments on which staff waived this student's late penalty
   * (#813): the cell's "waived" chip, with or without a grade item.
   */
  quiz_waived_ids?: string[];
  email?: string | null;
  school_id?: string | null;
  /** Teams view only: the row is a team, and these are its members on the roster. */
  members?: { id: string; name: string | null; login: string | null }[];
}

/** A team with members, by member id: one row of the Teams view. */
export interface GradebookTeam {
  id: string;
  name: string;
  member_ids: string[];
}

/** Open repo-assignment regrade requests: submission id → request id. */
export interface GradebookOpenRegrades {
  submissions: Record<string, string>;
}

interface Membership {
  id: string | number;
  user_id: string | number;
  letter_grade?: string | null;
  /** The private staff note (owner and teacher, like this page). */
  comment?: string | null;
  /** The viewer's own row (staff who are also enrolled): no note, no override control. */
  is_viewer?: boolean;
  /** The class creator's test student ("Student view"): tagged, never counted. */
  is_test_student?: boolean;
}

/** A published assignment: one column, under its module's group header. */
export interface GradebookAssignment {
  id: string;
  title: string;
  weight: number;
  is_extra_credit: boolean;
  type: string;
  module_id: string;
  module_title?: string;
  created_at?: string | Date;
  repository_id?: string | null;
  student_deadline?: string | Date | null;
  /** When a QUIZ or FORM opens to students; null = when published. */
  release_at?: string | Date | null;
  submission_mode?: string;
  grades_released?: boolean;
  quiz_id?: string | null;
  form_id?: string | null;
  /** The repository's type (INDIVIDUAL / GROUP); null for quiz and form columns. */
  repository_type?: string | null;
}

/** Per-student state for quiz and form assignments, keyed by assignment id then user id. */
export interface GradebookActivity {
  /**
   * `emoji`: the counting attempt's effective grade as the classroom's emoji,
   * or null when no completed attempt is scored. No quiz number reaches the
   * page outside the grade items (E1).
   */
  /** `scored`: the counting attempt has a score (absent on older payloads). */
  quiz: Record<
    string,
    Record<
      string,
      { completed: boolean; scored?: boolean; emoji: string | null; orphaned?: boolean }
    >
  >;
  form: Record<string, Record<string, { submitted: boolean }>>;
  /** Hand-ins (SUBMISSION): who handed in, and whether it is graded (absent on older payloads). */
  handin?: Record<string, Record<string, { submitted: boolean; graded: boolean }>>;
}

/** The classroom's modules, in course order: one column group each. */
export interface GradebookModule {
  id: string;
  title: string;
  position: number;
}

/** A submission row with the fields the Prisma extension computes at read time. */
type Submission = GitRepoAssignment & {
  assignment_id?: string | number;
  status?: string;
  closed_at?: string | Date | null;
  is_late?: boolean;
  num_late_hours?: number;
  should_be_zero?: boolean;
};

type EmojiMappings = Record<string, number>;
export type RowFilter = 'all' | 'ungraded' | 'missing' | 'late';
export type GradebookView = 'students' | 'teams';
export type GradeDisplay = 'emoji' | 'numbers';

interface GradesTableProps {
  emojiMappings: EmojiMappings;
  modules: GradebookModule[];
  assignments: GradebookAssignment[];
  students: Student[];
  settings: OrganizationSettings;
  letterGradeMappings: LetterGradeMappingEntry[];
  memberships: Membership[];
  activity?: GradebookActivity;
  /** Whether students see their final grade (the Override, else the Letter column). */
  finalGradesReleased?: boolean;
  /** Owner only: may release or hide final grades. */
  canReleaseFinalGrades?: boolean;
  /** The class has an LMS course link: the header links to Gradebook → LMS. */
  hasCourseLink?: boolean;
  openRegrades?: GradebookOpenRegrades;
  /** Resolved-and-accepted repo-assignment requests, same shape: the cell's own "Adjusted" marker. */
  approvedRegrades?: GradebookOpenRegrades;
  teams?: GradebookTeam[];
}

/** The student's submission row for an assignment, wherever its git repo sits. */
type StudentGitRepo = GitRepo & {
  id?: string;
  name?: string;
  student_id?: string | null;
  team_id?: string | null;
};

const findSubmissionWithRepo = (
  student: Student,
  assignmentId: string
): { sub: Submission; repo: StudentGitRepo } | undefined => {
  for (const repo of student.git_repos as StudentGitRepo[]) {
    const found = (repo.assignments as Submission[] | undefined)?.find(
      ra =>
        String(ra.assignment_id ?? (ra.assignment as { id?: string } | undefined)?.id) ===
        assignmentId
    );
    if (found) return { sub: found, repo };
  }
  return undefined;
};

const findSubmission = (student: Student, assignmentId: string): Submission | undefined =>
  findSubmissionWithRepo(student, assignmentId)?.sub;

/**
 * The class median: the middle value, or the mean of the two middle values.
 * Not simple-statistics' `median`, which since 7.8.9 interpolates
 * (`a + 0.5 * (b - a)`) and can land one ulp off `(a + b) / 2`, enough to flip
 * the one-decimal display (0.99 and 28.11: 14.5 here, 14.6 there).
 */
export const classMedian = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const isGraded = (s: Submission | undefined) => Boolean(s && (s.grades?.length ?? 0) > 0);
const isLate = (s: Submission | undefined) => Boolean(s?.is_late && !s.is_late_override);
const isSubmitted = (s: Submission | undefined) => s?.status === 'CLOSED';
/** To grade: submitted with no grade yet, or an open regrade request on it. */
const needsGrading = (s: Submission, openRegradeSubmissions: Record<string, string>) =>
  (isSubmitted(s) && !isGraded(s)) || Boolean(openRegradeSubmissions[String(s.id)]);

const quizItemOf = (student: Student, assignmentId: string): GradedItem | undefined =>
  (student.quiz_items ?? []).find(item => item.assignment_id === assignmentId);
/** The value a quiz adds to the totals (late-penalised; 0 when counted zero), or null. */
const quizValueOf = (student: Student, assignmentId: string): number | null => {
  const item = quizItemOf(student, assignmentId);
  return item ? gradedItemValue(item) : null;
};
/** Whether a quiz has not opened to students yet (`release_at` still ahead). */
const opensLater = (assignment: GradebookAssignment, now = Date.now()) =>
  assignment.release_at != null && new Date(assignment.release_at).getTime() > now;
/**
 * Completed attempts with no score yet and nothing counted: the score is
 * still to come. Never a counted zero (that has an item).
 */
const quizPending = (activity: GradebookActivity, student: Student, assignmentId: string) => {
  if (quizItemOf(student, assignmentId)) return false;
  const q = activity.quiz[assignmentId]?.[student.id];
  return Boolean(q?.completed && q.emoji === null);
};
/** A hand-in handed in and not graded yet: something to grade. */
const handInPending = (activity: GradebookActivity, student: Student, assignmentId: string) => {
  const h = activity.handin?.[assignmentId]?.[student.id];
  return Boolean(h?.submitted && !h.graded);
};
/**
 * Whether a student's row passes the gradebook filter, over the visible
 * columns. "Has something to grade" includes a quiz whose score is still to
 * come; missing and late include quiz items.
 */
export const matchesRowFilter = (
  student: Student,
  rowFilter: RowFilter,
  columnsSpec: readonly GradebookAssignment[],
  activity: GradebookActivity,
  openRegradeSubmissions: Record<string, string> = {}
): boolean => {
  if (rowFilter === 'all') return true;
  const subs = columnsSpec.filter(a => a.type === 'REPO').map(a => findSubmission(student, a.id));
  const quizColumns = columnsSpec.filter(a => a.type === 'QUIZ' || a.type === 'SUBMISSION');
  const quizItems = quizColumns.flatMap(a => quizItemOf(student, a.id) ?? []);
  if (rowFilter === 'ungraded')
    return (
      subs.some(s => s && needsGrading(s, openRegradeSubmissions)) ||
      quizColumns.some(a =>
        a.type === 'SUBMISSION'
          ? handInPending(activity, student, a.id)
          : quizPending(activity, student, a.id)
      )
    );
  if (rowFilter === 'missing')
    return subs.some(s => s?.should_be_zero) || quizItems.some(i => i.counts_as_zero);
  if (rowFilter === 'late')
    return subs.some(s => isLate(s)) || quizItems.some(i => i.late_hours > 0);
  return true;
};
/**
 * Whether the breakpoints in the popover differ from the saved ones. Edits
 * there are never saved, while students' final grades read the saved cutoffs,
 * so the Letter column then shows letters students would not get.
 */
export const breakpointsEdited = (
  saved: readonly LetterGradeMappingEntry[],
  local: readonly LetterGradeMappingEntry[]
): boolean => {
  const savedMin = new Map(saved.map(m => [m.letter_grade, m.min_grade]));
  return (
    saved.length !== local.length ||
    local.some(m => !savedMin.has(m.letter_grade) || savedMin.get(m.letter_grade) !== m.min_grade)
  );
};

/** Teams view rows: a team's members from the roster, and the repos they share. */
export const buildTeamRows = (teams: readonly GradebookTeam[], students: readonly Student[]) => {
  const byId = new Map(students.map(s => [s.id, s]));
  return teams.flatMap(team => {
    const members = team.member_ids.flatMap(id => byId.get(id) ?? []);
    if (members.length === 0) return [];
    const repos = new Map<string, GitRepo>();
    for (const member of members) {
      for (const repo of member.git_repos as StudentGitRepo[]) {
        if (repo.team_id === team.id) repos.set(String(repo.id ?? repo.name), repo);
      }
    }
    const row: Student = {
      id: team.id,
      name: team.name,
      login: null,
      avatar_url: null,
      git_repos: [...repos.values()],
      quiz_items: [],
      members: members.map(m => ({ id: m.id, name: m.name, login: m.login })),
    };
    return [row];
  });
};

// A stable subscribe with no notifications of its own: `stored` below only
// ever changes from this hook's own `set`, which a plain `override` state
// re-render already picks up, so nothing needs to wake it between those.
const noRememberedUpdates = () => () => {};

/** A per-viewer setting kept in this browser; the default until it has been read. */
const useRemembered = <T extends string>(key: string, initial: T, allowed: readonly T[]) => {
  // The real, already-stored value synchronously, on every client render —
  // a remount from an in-app navigation included, not just a first page
  // load — while still matching the server's render for hydration
  // (useHydrated.ts, same pattern). A plain useState read in an effect
  // would show the default for a beat first on every such remount, not
  // only the first one, flashing whatever that default changes (a
  // column's width and position among them).
  const stored = useSyncExternalStore(
    noRememberedUpdates,
    () => {
      try {
        const value = window.localStorage.getItem(key) as T | null;
        return value && allowed.includes(value) ? value : initial;
      } catch {
        return initial;
      }
    },
    () => initial
  );
  // This mount's own choice, once the viewer has made one — stored's
  // snapshot does not change on its own (see noRememberedUpdates), so a
  // click needs real state to re-render immediately.
  const [override, setOverride] = useState<T | null>(null);
  const value = override ?? stored;
  const set = (next: T) => {
    setOverride(next);
    try {
      window.localStorage.setItem(key, next);
    } catch {
      // Storage unavailable: the choice lasts for this page only.
    }
  };
  return [value, set] as const;
};

/**
 * The gradebook: students as rows, one column per published assignment
 * grouped under its module, each module closing with its own total, and the
 * class Total pinned beside the student. Repo cells grade in place through the
 * hover picker, and open the submission panel (a child route) beside the
 * table, which walks the cells still to grade. The Teams view shows one row
 * per team over the group repository columns only.
 */
// Stable defaults, so a missing prop does not defeat the memoized grid.
const NO_MODULES: GradebookModule[] = [];
const NO_ACTIVITY: GradebookActivity = { quiz: {}, form: {} };
const NO_REGRADES: GradebookOpenRegrades = { submissions: {} };
const NO_TEAMS: GradebookTeam[] = [];
const PAGE_SIZE = 50;

/** A cell id usable inside a CSS attribute selector (uuids and numeric ids). */
const cssId = (id: string) => id.replace(/[^\w-]/g, '');

const GradesTable = (props: GradesTableProps) => {
  const {
    emojiMappings,
    modules = NO_MODULES,
    assignments,
    students,
    settings,
    letterGradeMappings: initialLetterGradeMappings,
    memberships,
    activity = NO_ACTIVITY,
    finalGradesReleased = false,
    canReleaseFinalGrades = false,
    hasCourseLink = false,
    openRegrades = NO_REGRADES,
    approvedRegrades = NO_REGRADES,
    teams = NO_TEAMS,
  } = props;
  const [letterGradeMappings, setLetterGradeMappings] = useState(initialLetterGradeMappings);
  const [rowFilter, setRowFilter] = useState<RowFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const { class: classSlug, submissionId: openSubmissionId } = useParams();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const rolePrefix = pathname.split('/')[1];
  const base = `/${rolePrefix}/${classSlug}`;
  const { isDarkMode } = useDarkMode();
  // The panel's URL keeps the gradebook's own search params, so closing it
  // lands on the same gradebook.
  const panelHref = (submissionId: string) => `${base}/grades/submissions/${submissionId}${search}`;
  // Read by handlers inside the memoized grid, so opening or walking the
  // panel never rebuilds it.
  const openIdRef = useRef(openSubmissionId);
  openIdRef.current = openSubmissionId;

  /*
   * The walk the panel follows, frozen while the panel is open: grading a
   * cell re-sorts the table (by Total, or by its column) and can drop the row
   * from the filter, and a walk rebuilt from the table would then skip cells.
   * It is taken from the table as shown when the panel opens, and again when
   * the viewer changes the sort, filter, search, view or columns, or presses
   * Start. A ref, set during render: the snapshot is derived from the render
   * that opened the panel, and setting it again is a no-op.
   */
  const frozenWalkRef = useRef<WalkCell[] | null>(null);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const unfreeze = () => {
    frozenWalkRef.current = null;
  };

  const [storedView, setStoredView] = useRemembered<GradebookView>(
    'classmoji.gradebook.view',
    'students',
    ['students', 'teams']
  );
  const [display, setDisplay] = useRemembered<GradeDisplay>(
    'classmoji.gradebook.display',
    'emoji',
    ['emoji', 'numbers']
  );
  // The Teams view is group repository work, which a class whose students
  // need no git account never has.
  const noRepos = useStore(state => studentsWithoutGit(state.classroom));
  const teamRows = useMemo(
    () => (noRepos ? [] : buildTeamRows(teams, students)),
    [noRepos, teams, students]
  );
  // A remembered Teams view falls back to Students in a classroom without teams.
  const view: GradebookView = storedView === 'teams' && teamRows.length > 0 ? 'teams' : 'students';
  const isTeams = view === 'teams';
  const setView = (next: GradebookView) => {
    unfreeze();
    setStoredView(next);
  };

  // Every published assignment is a column, grouped under its module in the
  // course's module order (the same shape as the student report); inside a
  // module, columns run in the order the assignments were created.
  const groups = useMemo(() => {
    const byCreated = (x: GradebookAssignment, y: GradebookAssignment) =>
      new Date(x.created_at ?? 0).getTime() - new Date(y.created_at ?? 0).getTime() ||
      x.title.localeCompare(y.title);
    const position = new Map(modules.map(m => [m.id, m.position]));
    const byModule = new Map<string, { id: string; title: string; items: GradebookAssignment[] }>();
    for (const a of assignments) {
      const g = byModule.get(a.module_id) ?? {
        id: a.module_id,
        title: a.module_title ?? modules.find(m => m.id === a.module_id)?.title ?? 'Module',
        items: [],
      };
      g.items.push(a);
      byModule.set(a.module_id, g);
    }
    return [...byModule.values()]
      .sort(
        (g, h) =>
          (position.get(g.id) ?? Infinity) - (position.get(h.id) ?? Infinity) ||
          g.title.localeCompare(h.title)
      )
      .map(g => ({
        ...g,
        // The Teams view shows team work only: group repository columns.
        items: [...g.items]
          .filter(a => !isTeams || (a.type === 'REPO' && a.repository_type === 'GROUP'))
          .sort(byCreated),
      }))
      .filter(g => g.items.length > 0);
  }, [assignments, modules, isTeams]);
  const columnsSpec = useMemo(() => groups.flatMap(g => g.items), [groups]);

  const itemsOf = (s: Student) => s.quiz_items ?? [];
  const finalOf = (s: Student) =>
    calculateStudentFinalGrade(s.git_repos, emojiMappings, settings, true, true, itemsOf(s));
  // A module's total is the same weighted math as the class total, run over
  // just that module's repo assignments and quiz items. Forms carry no grade.
  const moduleTotalOf = (s: Student, moduleId: string, assignmentIds: Set<string>) => {
    const repos = s.git_repos.map(repo => ({
      ...repo,
      assignments: (repo.assignments ?? []).filter(ra =>
        assignmentIds.has(String((ra as Submission).assignment_id))
      ),
    }));
    const items = itemsOf(s).filter(item => item.module_id === moduleId);
    return calculateStudentFinalGrade(repos, emojiMappings, settings, true, true, items);
  };
  // Closed by default: only useful once, at the end of the term, so it
  // shouldn't cost the Override column's width the rest of the time.
  // Remembered per browser, so leaving the gradebook and coming back
  // keeps it open through to the end of the term.
  const [storedOverrides, setStoredOverrides] = useRemembered<'open' | 'closed'>(
    'classmoji.gradebook.overrides',
    'closed',
    ['open', 'closed']
  );
  const showOverrides = storedOverrides === 'open';
  const setShowOverrides = (next: boolean | ((prev: boolean) => boolean)) => {
    const value = typeof next === 'function' ? next(showOverrides) : next;
    setStoredOverrides(value ? 'open' : 'closed');
  };
  // Collapsed modules show only their total column.
  const [collapsedModules, setCollapsedModules] = useState<Set<string>>(new Set());
  const toggleModule = (id: string) => {
    unfreeze();
    setCollapsedModules(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const rawOf = (s: Student) =>
    calculateStudentFinalGrade(s.git_repos, emojiMappings, settings, false, true, itemsOf(s));
  // Quizzes are individual work, so their items always count here.
  const individualOf = (s: Student) =>
    calculateStudentFinalGrade(s.git_repos, emojiMappings, settings, true, false, itemsOf(s));
  const membershipOf = (s: Student) => memberships.find(m => String(m.user_id) === String(s.id));
  // The letter the breakpoints (as edited here) give, by the function students
  // are shown their final grade with, before any override.
  const computedLetterOf = (s: Student) =>
    finalStudentGrade({
      submissions: s.git_repos.flatMap(repo => repo.assignments ?? []),
      items: itemsOf(s),
      emojiMappings,
      settings,
      letterGradeMappings,
    })?.letter ?? null;
  const gradeOf = (s: Student, assignmentId: string) => {
    const sub = findSubmission(s, assignmentId);
    return sub ? calculateAssignmentGrade(sub, emojiMappings, settings) : null;
  };

  // Every row of the current view, before search and filter.
  const viewRows = isTeams ? teamRows : students;
  const rows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return viewRows.filter(row => {
      if (q) {
        const hay = [
          row.name,
          row.login,
          row.email,
          ...(row.members ?? []).flatMap(m => [m.name, m.login]),
        ]
          .map(v => (v ?? '').toLowerCase())
          .join(' ');
        if (!hay.includes(q)) return false;
      }
      return matchesRowFilter(row, rowFilter, columnsSpec, activity, openRegrades.submissions);
    });
  }, [viewRows, searchQuery, rowFilter, columnsSpec, activity, openRegrades]);

  // The repo columns on screen (a collapsed module shows only its total).
  const walkColumnIds = useMemo(
    () =>
      groups
        .filter(g => isTeams || !collapsedModules.has(g.id))
        .flatMap(g => g.items)
        .filter(a => a.type === 'REPO')
        .map(a => a.id),
    [groups, collapsedModules, isTeams]
  );
  /** A row's submission in a repo column, and whether it is to grade. */
  const walkCellOf = (row: Student, assignmentId: string): WalkCellInput | null => {
    const sub = findSubmission(row, assignmentId);
    if (!sub) return null;
    return {
      submissionId: String(sub.id),
      needsGrading: needsGrading(sub, openRegrades.submissions),
    };
  };
  // Whether each submission of the view is to grade now, search and filter
  // aside: what a frozen walk reads its cells against.
  const needsGradingNow = useMemo(
    () =>
      new Map(
        walkOrder(
          viewRows,
          columnsSpec.filter(a => a.type === 'REPO').map(a => a.id),
          walkCellOf
        ).map(c => [c.submissionId, c.needsGrading])
      ),
    // walkCellOf reads only openRegrades beyond its arguments.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [viewRows, columnsSpec, openRegrades]
  );
  // The header's "N to grade" per column, over the rows the walk uses
  // (search and filter applied; each team submission once), so Start never
  // opens a cell outside the walk. Counting needs no order.
  const pendingCounts = useMemo(
    () => pendingByColumn(walkOrder(rows, walkColumnIds, walkCellOf)),
    // walkCellOf reads only openRegrades beyond its arguments.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, walkColumnIds, openRegrades]
  );
  // The live walk, for handlers inside the memoized grid (Start).
  const liveWalkRef = useRef<WalkCell[]>([]);

  // The table's sort, held here so the walk follows the rows as shown.
  const [sort, setSort] = useState<{ key: string; order: 'ascend' | 'descend' | null }>({
    key: 'total',
    order: 'descend',
  });
  const sortOrderOf = (key: string) => (sort.key === key ? sort.order : null);

  const changeLetterGradeMapping = (letterGrade: string, grade: number) =>
    setLetterGradeMappings(
      letterGradeMappings.map(m =>
        m.letter_grade === letterGrade ? { ...m, min_grade: grade } : m
      )
    );

  /**
   * A quiz cell. With a grade item it shows what the totals count as the
   * classroom's emoji (E1): the late-penalised score (amber when late, with
   * its late chip), an "adjusted" chip when staff adjusted the counting
   * attempt (D8; on time it shows the emoji staff picked, `quizItemEmoji`), a
   * "needs remap" chip when that adjustment's emoji left the scale (E17), or
   * Missing (a counted 0). Without one it shows when the quiz opens, or the
   * attempt state (before the deadline, running or unscored). A "waived" chip
   * follows a finished attempt's grade (or its pending score) where staff
   * waived the student's late penalty, as on a waived repo cell. Never on
   * Missing or Not attempted: a waiver takes away late penalties, not the
   * zero for not taking the quiz.
   */
  const renderQuizCell = (student: Student, assignment: GradebookAssignment): React.ReactNode => {
    const item = quizItemOf(student, assignment.id);
    const finished = activity.quiz[assignment.id]?.[student.id]?.completed === true;
    const waived =
      item?.late_waived === true ||
      (!item?.counts_as_zero &&
        finished &&
        (student.quiz_waived_ids ?? []).includes(assignment.id));
    const cell = renderQuizCellBody(student, assignment);
    return waived ? (
      <span className="inline-flex items-center gap-1.5">
        {cell}
        <Pill hue="orchid">Waived</Pill>
      </span>
    ) : (
      cell
    );
  };

  const renderQuizCellBody = (
    student: Student,
    assignment: GradebookAssignment
  ): React.ReactNode => {
    const item = quizItemOf(student, assignment.id);
    if (item?.counts_as_zero) {
      // Counts 0 in the totals; a running attempt past the deadline is one too.
      return <Pill hue="rose">Missing</Pill>;
    }
    const value = item ? gradedItemValue(item) : null;
    if (item && value !== null) {
      // QuizGradeEmoji's own lateHours prop already renders an "Nh late"
      // amber chip beside the grade — nothing further marks the cell late.
      return (
        <QuizGradeEmoji
          emoji={quizItemEmoji(item, value, emojiMappings)}
          adjusted={item.counting_adjusted === true}
          orphaned={item.counting_orphaned === true}
          lateHours={item.late_hours}
        />
      );
    }
    if (!item && opensLater(assignment)) {
      return <Pill hue="indigo">Opens {dayjs(assignment.release_at).format('MMM D')}</Pill>;
    }
    const q = activity.quiz[assignment.id]?.[student.id];
    return !q ? (
      <Pill hue="neutral">Not attempted</Pill>
    ) : !q.completed ? (
      <Pill hue="indigo">In progress</Pill>
    ) : q.emoji === null ? (
      <Pill hue="mint">Completed</Pill>
    ) : (
      <QuizGradeEmoji emoji={q.emoji} orphaned={q.orphaned === true} />
    );
  };

  /**
   * A hand-in cell: the grade the totals count as the classroom's emoji (the
   * one staff picked while no late penalty lowers it; amber and a late chip
   * when late), Missing for a counted 0, "To grade" for one handed in and not
   * graded, else when it opens or a dash.
   */
  const renderHandInCell = (
    student: Student,
    assignment: GradebookAssignment
  ): React.ReactNode => {
    const item = quizItemOf(student, assignment.id);
    if (item?.counts_as_zero) return <Pill hue="rose">Missing</Pill>;
    const value = item ? gradedItemValue(item) : null;
    if (item && value !== null) {
      // QuizGradeEmoji's own lateHours prop already renders an "Nh late"
      // amber chip beside the grade — nothing further marks the cell late.
      const body = (
        <QuizGradeEmoji
          emoji={quizItemEmoji({ ...item, counting_adjusted: true }, value, emojiMappings)}
          lateHours={item.late_hours}
        />
      );
      return item.late_waived ? (
        <span className="inline-flex items-center gap-1.5">
          {body}
          <Pill hue="orchid">Waived</Pill>
        </span>
      ) : (
        body
      );
    }
    if (opensLater(assignment)) {
      return <Pill hue="indigo">Opens {dayjs(assignment.release_at).format('MMM D')}</Pill>;
    }
    const h = activity.handin?.[assignment.id]?.[student.id];
    return h?.submitted ? (
      <Pill hue="indigo">To grade</Pill>
    ) : (
      <span className="text-ink-4">–</span>
    );
  };

  const renderCell = (student: Student, assignment: GradebookAssignment) => {
    if (assignment.type === 'QUIZ') {
      const href = assignment.quiz_id ? `${base}/quizzes/${assignment.quiz_id}` : null;
      const body = renderQuizCell(student, assignment);
      const cls = 'flex items-center gap-2 min-h-9 -m-2 p-2 rounded-md';
      // An open quiz regrade is resolved from the per-assignment page, the
      // grading queue, or the Regrade/Resubmit Requests tab — never a
      // fourth place in the gradebook, so the cell says nothing about it.
      return href ? (
        <Link to={href} className={`${cls} text-ink-1 hover:ring-1 hover:ring-line`}>
          {body}
        </Link>
      ) : (
        <div className={cls}>{body}</div>
      );
    }
    if (assignment.type === 'SUBMISSION') {
      const body = renderHandInCell(student, assignment);
      return (
        <Link
          to={`${base}/handins/${assignment.id}`}
          className="flex items-center gap-2 min-h-9 -m-2 p-2 rounded-md text-ink-1 hover:ring-1 hover:ring-line"
        >
          {body}
        </Link>
      );
    }
    if (assignment.type === 'FORM') {
      const f = activity.form[assignment.id]?.[student.id];
      return f?.submitted ? (
        <Pill hue="mint">Responded</Pill>
      ) : (
        <Pill hue="neutral">No response</Pill>
      );
    }
    const hit = findSubmissionWithRepo(student, assignment.id);
    const sub = hit?.sub;
    const regradeOpen = Boolean(sub && openRegrades.submissions[String(sub.id)]);
    const late = isLate(sub);
    const ghost = (
      <IconGhost size={20} stroke={1.75} className="text-ink-ghost shrink-0" aria-hidden />
    );
    let body: React.ReactNode;

    if (!sub) {
      body = <span className="text-ink-4">–</span>;
    } else if (isGraded(sub)) {
      // Read-only: the student's current grade, regraded or not — grading
      // happens in the submission panel this cell opens, not here. An open
      // regrade's own "In Review" pill marks the cell, so that doesn't
      // depend on opening the panel to find out; a resolved, accepted one
      // gets "Adjusted" instead, so a grade a regrade changed never looks
      // like any other grade. Late gets its own amber pill rather than a
      // tint on the whole cell, same as the ungraded ghost icon below.
      const numeric = calculateAssignmentGrade(sub, emojiMappings, settings);
      const grade =
        display === 'emoji' ? (
          <span className="inline-flex items-center gap-0.5" data-testid="gradebook-cell-emoji">
            {(sub.grades ?? []).map((g, i) => (
              <Emoji key={(g as { id?: string }).id ?? i} emoji={g.emoji} fontSize={16} />
            ))}
          </span>
        ) : (
          <span className="font-semibold tabular-nums">
            {numeric === null ? '–' : Math.round(numeric * 10) / 10}
          </span>
        );
      const regradeApproved = Boolean(approvedRegrades.submissions[String(sub.id)]);
      if (sub.is_late_override || late || regradeOpen || regradeApproved) {
        body = (
          <span className="inline-flex items-center gap-1.5">
            {grade}
            {sub.is_late_override && <Pill hue="orchid">Waived</Pill>}
            {late && <Pill hue="amber">Late</Pill>}
            {regradeOpen ? (
              <Pill hue="indigo">In Review</Pill>
            ) : (
              regradeApproved && <Pill hue="orchid">Adjusted</Pill>
            )}
          </span>
        );
      } else {
        body = grade;
      }
    } else if (isSubmitted(sub)) {
      // Not graded yet: the same ghost icon EmojiGrader shows for an
      // ungraded submission elsewhere, but purely visual here — clicking
      // anywhere in the cell opens the submission panel, where grading
      // actually happens.
      body = late ? (
        <span className="inline-flex items-center gap-1.5">
          {ghost}
          <Pill hue="amber">Late</Pill>
        </span>
      ) : (
        ghost
      );
    } else if (sub.should_be_zero) {
      // Nothing was ever turned in and the deadline has passed: still
      // nothing graded here, so the same ghost icon pairs with Missing
      // instead of Late.
      body = (
        <span className="inline-flex items-center gap-1.5">
          {ghost}
          <Pill hue="rose">Missing</Pill>
        </span>
      );
    } else {
      // Honey everywhere "Not submitted" shows — see RepositoryAssignmentStatus.tsx,
      // SubmissionPanel.tsx and CourseworkTags.tsx's same convention.
      body = <Pill hue="honey">Not submitted</Pill>;
    }

    // The open cell is marked by a style rule keyed on this attribute (see
    // the <style> below), so walking the panel re-renders no cell.
    return (
      <div
        className="flex items-center gap-2 min-h-9 -m-2 p-2 rounded-md"
        data-gradebook-cell={sub ? cssId(String(sub.id)) : undefined}
      >
        {sub ? (
          // Opens the submission panel beside the gradebook; grading happens there.
          <Link
            to={panelHref(String(sub.id))}
            preventScrollReset
            // The open cell is already showing: no navigation, no reload.
            onClick={e => {
              if (openIdRef.current === String(sub.id)) e.preventDefault();
            }}
            className="text-ink-1 hover:underline underline-offset-2"
            data-testid="gradebook-cell-open"
          >
            {body}
          </Link>
        ) : (
          body
        )}
      </div>
    );
  };

  // The columns, rebuilt only when what the cells show changes: never on a
  // panel step, which would re-render every cell (totals, pickers).
  const columns = useMemo(() => {
    const assignmentColumn = (assignment: GradebookAssignment) => {
      const due = assignment.student_deadline
        ? dayjs(assignment.student_deadline).format('MMM D')
        : null;
      const pending = assignment.type === 'REPO' ? (pendingCounts.get(assignment.id) ?? 0) : 0;
      // The column's first cell to grade among the rows shown; a fresh walk
      // starts from the table as it is now.
      const start = (e: React.MouseEvent) => {
        // The header sorts on click; Start must not.
        e.stopPropagation();
        const first = firstInColumn(liveWalkRef.current, assignment.id);
        if (!first) return;
        unfreeze();
        if (first.submissionId === openIdRef.current) rerender();
        else navigate(panelHref(first.submissionId), { preventScrollReset: true });
      };
      return {
        title: (
          <div className="flex flex-col gap-0.5 min-w-0">
            <Link
              to={`${base}/assignments/${assignment.id}`}
              className="truncate text-ink-1 hover:underline underline-offset-2"
              title={assignment.title}
            >
              {assignment.title}
            </Link>
            <span className="text-[11px] font-medium text-ink-3">
              {assignment.weight}%{assignment.is_extra_credit ? ' EC' : ''}
              {due ? ` · due ${due}` : ''}
            </span>
            {pending > 0 && (
              <span className="pt-0.5">
                <button
                  type="button"
                  onClick={start}
                  className="cursor-pointer hover:underline underline-offset-2"
                  data-testid="gradebook-column-start"
                >
                  <Pill hue="indigo">{pending} to grade · Start</Pill>
                </button>
              </span>
            )}
          </div>
        ),
        key: `a-${assignment.id}`,
        width: 170,
        sortOrder: sortOrderOf(`a-${assignment.id}`),
        sorter: (a: Student, b: Student) => {
          if (assignment.type === 'QUIZ' || assignment.type === 'SUBMISSION') {
            // The value the totals count, so the order matches the cells.
            return (quizValueOf(a, assignment.id) ?? -1) - (quizValueOf(b, assignment.id) ?? -1);
          }
          if (assignment.type === 'FORM') {
            const fa = activity.form[assignment.id]?.[a.id]?.submitted ? 1 : 0;
            const fb = activity.form[assignment.id]?.[b.id]?.submitted ? 1 : 0;
            return fa - fb;
          }
          return (gradeOf(a, assignment.id) ?? -1) - (gradeOf(b, assignment.id) ?? -1);
        },
        render: (_: unknown, student: Student) => renderCell(student, assignment),
      };
    };
    const nameColumn: NonNullable<TableProps<Student>['columns']>[number] = isTeams
      ? {
          title: (
            <div className="flex flex-col gap-0.5">
              <span>Team</span>
              <span className="text-[11px] font-medium text-ink-3">
                {teamRows.length} team{teamRows.length === 1 ? '' : 's'}
              </span>
            </div>
          ),
          key: 'student',
          fixed: 'left',
          width: 220,
          sortOrder: sortOrderOf('student'),
          sorter: (a, b) => (a.name ?? '').localeCompare(b.name ?? ''),
          render: (_: unknown, team) => (
            <div className="flex flex-col min-w-0" data-testid="gradebook-team-row">
              <span className="truncate font-semibold text-ink-1">{team.name}</span>
              <span className="truncate text-xs text-ink-3">
                {(team.members ?? []).map(m => m.name ?? m.login ?? '').join(', ')}
              </span>
            </div>
          ),
        }
      : {
          title: (
            <div className="flex flex-col gap-0.5">
              <span>Student</span>
              <span className="text-[11px] font-medium text-ink-3">{students.length} enrolled</span>
            </div>
          ),
          key: 'student',
          fixed: 'left',
          width: 220,
          sortOrder: sortOrderOf('student'),
          sorter: (a, b) => (a.name ?? a.login ?? '').localeCompare(b.name ?? b.login ?? ''),
          render: (_: unknown, student) => {
            const studentMembership = membershipOf(student);
            return (
              <div className="flex items-center gap-1">
                <Link
                  to={`${base}/students/${memberPathKey(student)}`}
                  className="block min-w-0 flex-1 hover:underline underline-offset-2"
                >
                  <UserThumbnailView user={student} truncate />
                </Link>
                {studentMembership?.is_test_student && <TestStudentTag />}
                {studentMembership && !studentMembership.is_viewer && (
                  <StaffNoteButton
                    student={student}
                    membershipId={String(studentMembership.id)}
                    note={studentMembership.comment ?? null}
                    actionPath={`${base}/grades`}
                  />
                )}
              </div>
            );
          },
        };

    // The Teams view: team work only, so no totals and no letter.
    const teamColumns: TableProps<Student>['columns'] = [
      nameColumn,
      ...groups.map(group => ({
        title: <span className="font-semibold">{group.title}</span>,
        key: `group-${group.id}`,
        children: group.items.map(assignment => assignmentColumn(assignment)),
      })),
    ];

    const studentColumns: TableProps<Student>['columns'] = [
      nameColumn,
      ...groups.map(group => {
        const collapsed = collapsedModules.has(group.id);
        const ids = new Set(group.items.map(a => a.id));
        const totalColumn = {
          title: (
            <div className="flex flex-col gap-0.5">
              <span>Module total</span>
              <span className="text-[11px] font-medium text-ink-3">
                {group.items.length} assignment{group.items.length === 1 ? '' : 's'}
              </span>
            </div>
          ),
          key: `module-total-${group.id}`,
          width: 120,
          // The module's subtotal: one tint on its header and its cells. The
          // header needs the forced form to beat antd's header fill; the cells
          // keep the plain one so the row hover still shows.
          className: 'bg-page-over',
          onHeaderCell: () => ({ className: 'bg-page-over!' }),
          sortOrder: sortOrderOf(`module-total-${group.id}`),
          sorter: (a: Student, b: Student) =>
            moduleTotalOf(a, group.id, ids) - moduleTotalOf(b, group.id, ids),
          render: (_: unknown, student: Student) => {
            const total = moduleTotalOf(student, group.id, ids);
            return total >= 0 ? (
              <span className="font-semibold tabular-nums">{Math.round(total * 10) / 10}</span>
            ) : (
              <span className="text-ink-4">–</span>
            );
          },
        };
        return {
          title: (
            <span className="inline-flex items-center gap-1.5 font-semibold">
              <DisclosureChevronButton
                expanded={!collapsed}
                onClick={() => toggleModule(group.id)}
                label={collapsed ? `Expand ${group.title}` : `Collapse ${group.title}`}
              />
              {group.title}
            </span>
          ),
          key: `group-${group.id}`,
          children: collapsed
            ? [totalColumn]
            : [...group.items.map(assignment => assignmentColumn(assignment)), totalColumn],
        };
      }),
      {
        title: (
          <div className="flex flex-col gap-0.5">
            <span>Total</span>
            <span className="text-[11px] font-medium text-ink-3">weighted score</span>
          </div>
        ),
        key: 'total',
        fixed: 'right',
        width: 120,
        // Highest total first until the viewer sorts otherwise (the sort state's default).
        sortOrder: sortOrderOf('total'),
        sorter: (a, b) => finalOf(a) - finalOf(b),
        render: (_: unknown, student) => {
          const final = finalOf(student);
          if (!(final >= 0)) return <span className="text-ink-4">–</span>;
          const raw = rawOf(student);
          const individual = individualOf(student);
          const tip = (
            <div className="text-xs flex flex-col gap-0.5">
              <span>Before late penalties: {Math.round(raw * 10) / 10}</span>
              <span>
                Individual work only: {individual >= 0 ? Math.round(individual * 10) / 10 : '–'}
              </span>
            </div>
          );
          return (
            <Tooltip title={tip}>
              <span className="font-bold tabular-nums">{Math.round(final * 10) / 10}</span>
            </Tooltip>
          );
        },
      },
      {
        title: (
          // No positioning or height of its own on this wrapper: "Letter"
          // and the toggle are each absolute against the `<th>` itself
          // (its real, rowspan-tall height — a sized div of our own here
          // would only ever cover its own shorter height, leaving the
          // toggle sitting just beneath "from breakpoints" instead of the
          // cell's true bottom). The `<th>` already carries antd's own
          // position: sticky for `fixed: 'right'`, below, which already
          // serves as that containing block; setting position: relative
          // on it ourselves instead would win over that inline and break
          // the column's stickiness under horizontal scroll. Neither sets
          // left/right, so each keeps its own static (in-flow) position on
          // that axis — flush with the th's content edge, the same place
          // "Total" and every other plain header's own text starts;
          // `inset-x-0` would instead sit flush with the th's padding
          // edge, outside that inset, adrift from it.
          <div>
            <div className="absolute top-1/2 flex -translate-y-1/2 flex-col gap-0.5">
              <span className="block">Letter</span>
              <span className="block text-[11px] font-medium text-ink-3">from breakpoints</span>
            </div>
            <button
              type="button"
              onClick={e => {
                // The header sorts on click; the toggle must not.
                e.stopPropagation();
                setShowOverrides(v => !v);
              }}
              className="absolute bottom-1.5 text-left text-[11px] font-medium text-amber-ink hover:underline underline-offset-2 cursor-pointer"
              data-testid="gradebook-toggle-overrides"
            >
              {showOverrides ? 'Hide overrides' : 'Show overrides'}
            </button>
          </div>
        ),
        key: 'letter',
        fixed: 'right',
        width: 100,
        render: (_: unknown, student) => {
          // The letter the breakpoints give, as edited here. Students see the
          // Override instead when one is set (finalStudentGrade), so the
          // computed letter is struck through then.
          const override = membershipOf(student)?.letter_grade ?? null;
          const letter = computedLetterOf(student);
          if (!letter) return <span className="text-ink-4">–</span>;
          return (
            <Tooltip title={override ? `Students see the override, ${override}` : undefined}>
              <LetterGradePill
                letter={letter}
                className={override ? 'line-through opacity-50' : undefined}
              />
            </Tooltip>
          );
        },
      },
      // Closed by default (Letter's own "Show overrides" caption opens it):
      // only useful once, at the end of the term, so it costs no column
      // width the rest of it.
      ...(showOverrides
        ? [
            {
              title: (
                <div className="flex flex-col gap-0.5">
                  <span>Override</span>
                  <span className="text-[11px] font-medium text-ink-3">final letter</span>
                </div>
              ),
              key: 'override',
              fixed: 'right' as const,
              width: 110,
              render: (_: unknown, student: Student) => {
                const studentMembership = membershipOf(student);
                if (!studentMembership) return null;
                // The viewer's own row: no override control, and none is sent.
                if (studentMembership.is_viewer) return <span className="text-ink-4">–</span>;
                return (
                  <LetterOverrideCell
                    membershipId={String(studentMembership.id)}
                    override={studentMembership.letter_grade ?? null}
                    computed={computedLetterOf(student)}
                    letterGradeMappings={letterGradeMappings}
                    actionPath={`${base}/grades`}
                  />
                );
              },
            },
          ]
        : []),
    ];
    return isTeams ? teamColumns : studentColumns;
    // Everything the cells read; the helpers above close over these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    base,
    search,
    groups,
    collapsedModules,
    isTeams,
    teamRows,
    students,
    display,
    sort,
    pendingCounts,
    openRegrades,
    approvedRegrades,
    activity,
    emojiMappings,
    settings,
    memberships,
    letterGradeMappings,
    showOverrides,
  ]);

  // The rows in the order the table shows them, by the same sorter it uses
  // (antd negates it for descend; Array.prototype.sort is stable, as antd's).
  const sortedRows = useMemo(() => {
    const leaves = (cols: TableProps<Student>['columns']): NonNullable<typeof cols> =>
      (cols ?? []).flatMap(c => ('children' in c && c.children ? leaves(c.children) : [c]));
    const sorter = leaves(columns).find(c => c.key === sort.key)?.sorter;
    if (!sort.order || typeof sorter !== 'function') return rows;
    const dir = sort.order === 'descend' ? -1 : 1;
    return [...rows].sort((a, b) => dir * sorter(a, b, sort.order ?? undefined));
  }, [rows, sort, columns]);
  // The grading walk over the table as shown now.
  const liveWalk = useMemo(
    () => walkOrder(sortedRows, walkColumnIds, walkCellOf),
    // walkCellOf reads only openRegrades beyond its arguments.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sortedRows, walkColumnIds, openRegrades]
  );
  liveWalkRef.current = liveWalk;
  // Frozen while the panel is open (see frozenWalkRef), read against the
  // gradebook now: graded cells stay in place, rows that left the filter stay.
  if (!openSubmissionId) frozenWalkRef.current = null;
  else if (!frozenWalkRef.current) frozenWalkRef.current = liveWalk;
  const walk = frozenWalkRef.current
    ? freezeWalk(frozenWalkRef.current, needsGradingNow)
    : liveWalk;
  const outletContext: SubmissionPanelOutletContext = {
    walk,
    emojiMappings,
    gradesHref: `${base}/grades${search}`,
    panelHref,
  };

  // The table's page, held here so the panel can turn to the open cell's.
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  // Read by the effect below, which runs only when the open cell changes.
  const placement = useRef({ walk, sortedRows, pageSize });
  placement.current = { walk, sortedRows, pageSize };
  useEffect(() => {
    if (!openSubmissionId) return;
    const { walk: cells, sortedRows: shown, pageSize: size } = placement.current;
    const rowId = cells.find(c => c.submissionId === openSubmissionId)?.rowId;
    const index = rowId ? shown.findIndex(r => r.id === rowId) : -1;
    if (index >= 0) setPage(Math.floor(index / size) + 1);
    // Once the page has rendered: bring the cell into view, across too.
    const frame = requestAnimationFrame(() => {
      document
        .querySelector(`[data-gradebook-cell="${cssId(openSubmissionId)}"]`)
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [openSubmissionId]);

  const summary = useCallback(
    (pageData: readonly Student[]) => {
      const finals = pageData.map(finalOf).filter(g => g >= 0);
      if (finals.length === 0) return null;
      // One summary cell per VISIBLE column, in column order: a collapsed module
      // contributes only its total cell.
      const meanText = (values: number[]) => (values.length ? mean(values).toFixed(1) : '–');
      const summaryCells: { key: string; content: React.ReactNode }[] = groups.flatMap(group => {
        const ids = new Set(group.items.map(a => a.id));
        const assignmentCells = collapsedModules.has(group.id)
          ? []
          : group.items.map(a => {
              if (a.type === 'QUIZ' || a.type === 'SUBMISSION') {
                // Quiz cells are emoji only (E1): the class mean as the nearest
                // emoji on the classroom's scale, the quiz cells' own helper.
                const grades = pageData
                  .map(s => quizValueOf(s, a.id))
                  .filter((g): g is number => g !== null);
                return {
                  key: a.id,
                  content: (
                    <QuizGradeEmoji
                      emoji={
                        grades.length ? quizPercentageEmoji(mean(grades), emojiMappings) : null
                      }
                    />
                  ),
                };
              }
              const grades =
                a.type === 'REPO'
                  ? pageData.map(s => gradeOf(s, a.id)).filter((g): g is number => g !== null)
                  : [];
              return { key: a.id, content: meanText(grades) };
            });
        const totals = pageData.map(s => moduleTotalOf(s, group.id, ids)).filter(t => t >= 0);
        return [...assignmentCells, { key: `module-total-${group.id}`, content: meanText(totals) }];
      });
      return (
        <Table.Summary fixed>
          <Table.Summary.Row>
            <Table.Summary.Cell index={0}>
              <span className="text-xs font-semibold text-ink-3">Class</span>
            </Table.Summary.Cell>
            {summaryCells.map((cell, i) => (
              <Table.Summary.Cell key={cell.key} index={i + 1}>
                <span className="text-xs text-ink-2 tabular-nums">{cell.content}</span>
              </Table.Summary.Cell>
            ))}
            <Table.Summary.Cell index={summaryCells.length + 1}>
              <span className="text-xs text-ink-2 whitespace-nowrap">
                mean {mean(finals).toFixed(1)}
                <br />
                median {classMedian(finals).toFixed(1)}
              </span>
            </Table.Summary.Cell>
            <Table.Summary.Cell index={summaryCells.length + 2}></Table.Summary.Cell>
            <Table.Summary.Cell index={summaryCells.length + 3}></Table.Summary.Cell>
          </Table.Summary.Row>
        </Table.Summary>
      );
    },
    // The helpers above close over the scale and settings.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [groups, collapsedModules, emojiMappings, settings]
  );

  // The table itself, memoized as an element: React skips it while the panel
  // opens and walks, and the open cell's mark is the style rule below.
  const sortRef = useRef(sort);
  sortRef.current = sort;
  const gridHeaderBg = isDarkMode ? '#1c2030' : '#fafafa';
  const grid = useMemo(
    () => (
      <ConfigProvider
        theme={{
          components: {
            Table: {
              headerBg: gridHeaderBg,
              // The sorted column keeps the header and body colours: the arrow
              // already marks it.
              headerSortActiveBg: gridHeaderBg,
              headerSortHoverBg: gridHeaderBg,
              fixedHeaderSortActiveBg: gridHeaderBg,
              bodySortBg: 'var(--panel)',
              headerColor: isDarkMode ? '#d9dbe3' : '#374151',
              // One line colour for the grid, the module dividers and the edge.
              borderColor: 'var(--line)',
            },
          },
        }}
      >
        <Table<Student>
          dataSource={rows}
          columns={columns}
          rowKey="id"
          rowHoverable
          size="small"
          bordered
          sticky
          scroll={{
            x: isTeams
              ? 220 + columnsSpec.length * 170
              : 550 + (columnsSpec.length + groups.length) * 170,
          }}
          onChange={(pagination, _filters, sorter) => {
            if (pagination.current) setPage(pagination.current);
            if (pagination.pageSize) setPageSize(pagination.pageSize);
            const s = Array.isArray(sorter) ? sorter[0] : sorter;
            const next = { key: String(s?.columnKey ?? ''), order: s?.order ?? null };
            const prev = sortRef.current;
            if (next.key !== prev.key || next.order !== prev.order) {
              unfreeze();
              setSort(next);
            }
          }}
          pagination={{
            current: page,
            pageSize,
            showSizeChanger: true,
            showTotal: (total, range) =>
              `${range[0]}-${range[1]} of ${total} ${isTeams ? 'teams' : 'students'}`,
          }}
          summary={isTeams ? undefined : summary}
          locale={{
            emptyText: (
              <div className="text-center py-12 text-ink-3">
                <div className="font-medium">
                  {viewRows.length === 0
                    ? 'No students yet'
                    : isTeams
                      ? 'No team matches this filter'
                      : 'Nobody matches this filter'}
                </div>
                <div className="text-sm">
                  {viewRows.length === 0
                    ? 'Students appear here once they join the classroom.'
                    : 'Pick another filter or clear the search.'}
                </div>
              </div>
            ),
          }}
          className="cm-table-surface"
        />
      </ConfigProvider>
    ),
    // The handlers inside touch refs and state setters only.
    [rows, columns, summary, isDarkMode, isTeams, columnsSpec, groups, viewRows, page, pageSize]
  );

  return (
    <div className="min-h-full min-w-0">
      {/* The submission panel (child route), handed the walk. */}
      <Outlet context={outletContext} />
      {openSubmissionId && (
        <style>{`[data-gradebook-cell="${cssId(openSubmissionId)}"]{box-shadow:inset 0 0 0 2px var(--accent)}`}</style>
      )}
      <div className="flex flex-col gap-3 mt-2 mb-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 shrink-0">
            <PageTitle>Gradebook</PageTitle>
            {(searchQuery || rowFilter !== 'all') && (
              <Pill hue="neutral">
                {rows.length} of {viewRows.length}
              </Pill>
            )}
          </div>
          <div className="flex items-center gap-3 justify-end min-w-0">
            <SearchInput
              query={searchQuery}
              setQuery={value => {
                unfreeze();
                setPage(1);
                setSearchQuery(value);
              }}
              placeholder={isTeams ? 'Search teams' : 'Search students'}
              className="w-72"
            />
            <Select<RowFilter>
              value={rowFilter}
              onChange={next => {
                unfreeze();
                setPage(1);
                setRowFilter(next);
              }}
              className="w-72"
              options={[
                { value: 'all', label: 'Everyone' },
                { value: 'ungraded', label: 'Has something to grade' },
                { value: 'missing', label: 'Has a missing submission' },
                { value: 'late', label: 'Late somewhere' },
              ]}
            />
          </div>
        </div>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 shrink-0">
            {teamRows.length > 0 && (
              <Segmented<GradebookView>
                size="small"
                value={view}
                onChange={setView}
                options={[
                  { value: 'students', label: 'Students' },
                  { value: 'teams', label: 'Teams' },
                ]}
                data-testid="gradebook-view-toggle"
              />
            )}
            <Segmented<GradeDisplay>
              size="small"
              value={display}
              onChange={setDisplay}
              options={[
                { value: 'emoji', label: 'Emoji' },
                { value: 'numbers', label: 'Numbers' },
              ]}
              data-testid="gradebook-display-toggle"
            />
          </div>
          <div className="flex items-center gap-1.5 justify-end">
            {(canReleaseFinalGrades || finalGradesReleased) && (
              <FinalGradesControl
                released={finalGradesReleased}
                canRelease={canReleaseFinalGrades}
                breakpointsEdited={breakpointsEdited(
                  initialLetterGradeMappings,
                  letterGradeMappings
                )}
                actionPath={`${base}/grades`}
              />
            )}
            <Popover
              trigger="click"
              placement="bottomRight"
              content={
                <GradeSettings
                  letterGradeMappings={letterGradeMappings}
                  changeLetterGradeMapping={changeLetterGradeMapping}
                />
              }
            >
              <button type="button" aria-label="Letter grade breakpoints" className="btn btn-sm">
                <IconAdjustmentsHorizontal size={16} />
                Breakpoints
              </button>
            </Popover>
            {/* A plain link, so the browser downloads the file the route returns. */}
            <a href={`${base}/grades/export`} download className="btn btn-sm">
              <IconDownload size={16} />
              Export CSV
            </a>
            {hasCourseLink && (
              <Link to={`${base}/grades/lms`} className="btn btn-sm">
                <IconSchool size={16} />
                LMS
              </Link>
            )}
          </div>
        </div>
      </div>

      <div className="min-w-0">
        {grid}
        <div className="flex items-center gap-4 pt-3 text-xs text-ink-3 flex-wrap">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-amber-50 ring-1 ring-amber-200 dark:bg-amber-950/40 dark:ring-amber-800" />
            Late
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-red-50 ring-1 ring-red-200 dark:bg-red-950/40 dark:ring-red-800" />
            Missing
          </span>
          <span className="flex-1" />
          <span>Click a cell to open the submission. Click a student for their report.</span>
        </div>
      </div>
    </div>
  );
};

export default GradesTable;
