import dayjs from 'dayjs';
import { Suspense, useEffect, useState } from 'react';
import { animate, motion, useReducedMotion } from 'framer-motion';
import { Await, Link, useParams } from 'react-router';
import { Skeleton } from 'antd';
import { IconAlertCircle, IconX } from '@tabler/icons-react';
import getPrisma from '@classmoji/database';

import { ClassmojiService, getGitProvider } from '@classmoji/services';
import { requireClassroomAdmin } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import { EASE_OUT_QUINT } from '~/utils/motion';
import InstallAppBanner from '~/components/features/InstallAppBanner';
import ActiveClassLimitNotice, {
  isOverActiveClassLimit,
} from '~/components/features/plan/ActiveClassLimitNotice';
import SubmissionChart from './SubmissionChart';
import Leaderboard from './Leaderboard';
import GradingTabsCard from './GradingTabsCard';
import { AssignmentHeatmap, TAOpsTable, AtRiskStudents } from '~/components/features/dashboard';
import type { Route } from './+types/route';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug } = params;

  const gate = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'DASHBOARD',
    action: 'view_dashboard',
  });
  const { userId, classroom } = gate;

  if (!classroom) {
    throw new Response('Classroom not found', { status: 404 });
  }

  // The over-limit notice: only for the class's plan owner, and only on a class
  // that counts against them. Co-owners never see it (it is about someone
  // else's plan).
  let activeClassAllowance = null;
  if ((await ClassmojiService.planOwner.effectivePlanOwnerId(classroom.id)) === userId) {
    const allowance = await ClassmojiService.classroomLifecycle.allowanceFor(userId);
    if (isOverActiveClassLimit(allowance) && allowance.active.some(c => c.id === classroom.id)) {
      activeClassAllowance = { limit: allowance.limit, active: allowance.active };
    }
  }

  const gitOrgLogin = classroom.git_organization?.login;
  let githubOrganization = null;
  if (gitOrgLogin && classroom.git_organization?.github_installation_id) {
    try {
      const gitProvider = getGitProvider(classroom.git_organization);
      githubOrganization = await gitProvider.getOrganization(gitOrgLogin);
    } catch {
      // GitHub API unavailable; ignore for banner.
    }
  }

  const prisma = getPrisma();
  const submittedRepoAssignmentsPromise = prisma.gitRepoAssignment.count({
    where: {
      git_repo: { classroom: { slug: classSlug! } },
      status: 'CLOSED',
    },
  });
  // One read for the late tile, the late percentage and the total: late is
  // after the deadline plus any extension hours the student bought.
  const lateCountPromise = ClassmojiService.gitRepoAssignment.getLateCount(classSlug!);

  const dataPromise = Promise.all([
    ClassmojiService.classroomMembership.findUsersByRole(classroom.id, 'STUDENT'),
    ClassmojiService.helper.calculateClassLeaderboard(classSlug!),
    ClassmojiService.gitRepoAssignment.getGradingProgress(classSlug!),
    ClassmojiService.gitRepoAssignment.getCompletionProgress(classSlug!),
    lateCountPromise.then(ClassmojiService.gitRepoAssignment.latePercentage),
    ClassmojiService.gitRepoAssignment.findRecentlyClosed(
      classSlug!,
      dayjs().subtract(10, 'day').toDate(),
      dayjs().toDate()
    ),
    ClassmojiService.helper.findClassroomGradingProgressPerAssignment(classroom.id),
    ClassmojiService.gitRepoAssignmentGrader.findGradersProgress(classroom.id),
    lateCountPromise.then(({ total }) => total),
    submittedRepoAssignmentsPromise,
    lateCountPromise.then(({ late }) => late),
  ] as const).then(async data => {
    // Every student's grade (the leaderboard, the MCP's get_leaderboard row),
    // the students, recent submissions and the graders' progress: recorded
    // once the data is read, before it is streamed.
    const [students, leaderboard, , , , recent, , graders] = data;
    await recordView(request, gate, {
      resourceType: 'GRADES',
      tool: 'web:dashboard.view',
      data: {
        students: students.length,
        leaderboard: leaderboard.length,
        recent_submissions: recent.length,
        graders: graders.length,
      },
    });
    return data;
  });

  const analyticsPromise = Promise.all([
    ClassmojiService.dashboard.assignmentHealth(classroom.id),
    ClassmojiService.dashboard.taOps(classroom.id),
    ClassmojiService.dashboard.cohortOverview(classroom.id),
  ]).catch(() => null);

  return {
    data: dataPromise,
    analytics: analyticsPromise,
    githubOrganization,
    // Just-in-time install prompt: imported classrooms have no app installation
    // (github_installation_id is null) and aren't the example sandbox.
    appInstalled: Boolean(classroom.git_organization?.github_installation_id),
    isExample: classroom.is_example,
    gitOrgLogin: classroom.git_organization?.login ?? null,
    // Only GitHub orgs have an App to install; a GitLab/Gitea classroom must
    // never be told to install one.
    gitProvider: classroom.git_organization?.provider ?? null,
    githubAppName: process.env.GITHUB_APP_NAME,
    activeClassAllowance,
  };
};
// Larger classes count up a touch faster; clamped so it never snaps instantly.
const STATS_DURATION_BASE = 1.9;
const STATS_DURATION_MIN = 1.3;
const statsDurationFor = (studentCount: number) =>
  Math.max(STATS_DURATION_MIN, STATS_DURATION_BASE - studentCount * 0.01);

// Counts a number up from 0 to `value` on mount; static when reduced motion is on.
const AnimatedNumber = ({
  value,
  suffix,
  duration = STATS_DURATION_BASE,
}: {
  value: number;
  suffix?: string;
  duration?: number;
}) => {
  const reduced = useReducedMotion();
  const [display, setDisplay] = useState(reduced ? value : 0);

  useEffect(() => {
    if (reduced) {
      setDisplay(value);
      return;
    }
    const controls = animate(0, value, {
      duration,
      ease: EASE_OUT_QUINT,
      onUpdate: latest => setDisplay(Math.round(latest)),
    });
    return () => controls.stop();
  }, [value, reduced, duration]);

  return (
    <>
      {display}
      {suffix}
    </>
  );
};

interface StatItemProps {
  label: string;
  value: number;
  suffix?: string;
  subtitle?: string;
  valueColor?: string;
  accent?: React.ReactNode;
  statKey?: string;
  duration?: number;
}

const StatItem = ({
  label,
  value,
  suffix,
  subtitle,
  valueColor,
  accent,
  statKey,
  duration,
}: StatItemProps) => (
  <div
    className="min-w-0 flex items-start justify-between gap-3 rounded-2xl bg-panel ring-1 ring-line px-4 sm:px-5 py-4"
    data-stat={statKey}
  >
    <div className="min-w-0">
      <div className="text-xs font-medium text-ink-3">{label}</div>
      <div
        className="mt-1 text-2xl sm:text-3xl font-semibold tracking-tight leading-tight"
        style={valueColor ? { color: valueColor } : undefined}
        data-testid={statKey ? `stat-value-${statKey}` : undefined}
      >
        <AnimatedNumber value={value} suffix={suffix} duration={duration} />
      </div>
      {subtitle && <div className="mt-0.5 text-xs text-ink-3 truncate">{subtitle}</div>}
    </div>
    {accent && <div className="shrink-0 self-center">{accent}</div>}
  </div>
);

const RingChart = ({
  pct,
  color,
  duration = STATS_DURATION_BASE,
}: {
  pct: number;
  color: string;
  duration?: number;
}) => {
  const reduced = useReducedMotion();
  const size = 44;
  const stroke = 5;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const dash = (pct / 100) * c;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke="#F1F0EC"
        strokeWidth={stroke}
        className="dark:stroke-gray-800"
      />
      <motion.circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={c}
        initial={reduced ? false : { strokeDashoffset: c }}
        animate={{ strokeDashoffset: c - dash }}
        transition={reduced ? undefined : { duration, ease: EASE_OUT_QUINT }}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
};

const AdminDashboard = ({ loaderData }: Route.ComponentProps) => {
  const {
    data,
    analytics,
    githubOrganization,
    appInstalled,
    isExample,
    gitOrgLogin,
    gitProvider,
    githubAppName,
    activeClassAllowance,
  } = loaderData;
  const { class: classSlug } = useParams();
  const [bannerDismissed, setBannerDismissed] = useState(false);

  // `githubOrganization` is fetched ONLY when the app is installed, so with no
  // installation it is null and `undefined !== 'none'` used to be true — the
  // page then asserted "students can see each other's repositories" about an org
  // whose settings it had never read, on a classroom where GitHub is not
  // connected at all. Nothing here may speak about the org's live state unless
  // that state was actually fetched.
  const showBanner =
    !bannerDismissed &&
    Boolean(githubOrganization) &&
    githubOrganization?.default_repository_permission !== 'none';

  return (
    <div className="min-h-full flex flex-col gap-4">
      <h1 className="mt-2 mb-1 text-lg font-semibold text-ink-0">Dashboard</h1>

      {activeClassAllowance && <ActiveClassLimitNotice allowance={activeClassAllowance} />}

      {!appInstalled && !isExample && gitOrgLogin && gitProvider === 'GITHUB' && (
        <InstallAppBanner
          orgLogin={gitOrgLogin}
          githubAppName={githubAppName}
          classSlug={classSlug!}
        />
      )}

      {showBanner && (
        <div className="flex items-start gap-3 rounded-xl bg-[#FEF3EC] dark:bg-amber-900/20 border border-[#F4D8C5] dark:border-amber-800/40 px-4 py-3 text-sm text-[#8a5b3a] dark:text-amber-200">
          <IconAlertCircle size={18} className="shrink-0 mt-0.5" />
          <div className="flex-1">
            Students can see each other&apos;s repositories.{' '}
            <Link
              to={`/admin/${classSlug}/settings/repos`}
              className="font-semibold underline underline-offset-2"
            >
              Go to Settings
            </Link>{' '}
            to disable.
          </div>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setBannerDismissed(true)}
            className="shrink-0 p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
          >
            <IconX size={16} />
          </button>
        </div>
      )}

      {/* One boundary for both, so the dashboard appears in its final layout:
          analytics usually resolves first, and in a boundary of its own it
          rendered under the short stats skeleton, then got shoved down when
          the much taller stats section arrived. */}
      <Suspense
        fallback={
          <>
            <Skeleton active />
            <Skeleton active paragraph={{ rows: 6 }} />
          </>
        }
      >
        <Await resolve={data} errorElement={null}>
          {([
            students,
            leaderbord,
            gradingProgress,
            completedAssignmentsProgress,
            lateSubmissionsPercent,
            recentRepositoryAssignments,
            gradingProgressPerAssignment,
            assistantsProgress,
            totalRepoAssignments,
            submittedRepoAssignments,
            lateRepoAssignments,
          ]) => {
            const submittedSubtitle = totalRepoAssignments
              ? `${submittedRepoAssignments} of ${totalRepoAssignments} assignments`
              : 'no assignments yet';
            const lateSubtitle = lateRepoAssignments
              ? `${lateRepoAssignments} late submission${lateRepoAssignments === 1 ? '' : 's'}`
              : 'no late submissions';

            const statsDuration = statsDurationFor(students?.length || 0);

            return (
              <>
                <div data-tour="dashboard-stats" className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                  <StatItem
                    statKey="students"
                    label="Students"
                    value={students?.length || 0}
                    subtitle="enrolled"
                    duration={statsDuration}
                  />
                  <StatItem
                    statKey="submitted"
                    label="Submitted"
                    value={completedAssignmentsProgress || 0}
                    suffix="%"
                    valueColor="#619462"
                    subtitle={submittedSubtitle}
                    duration={statsDuration}
                  />
                  <StatItem
                    statKey="late"
                    label="Late"
                    value={lateSubmissionsPercent || 0}
                    suffix="%"
                    subtitle={lateSubtitle}
                    duration={statsDuration}
                  />
                  <StatItem
                    statKey="grading"
                    label="Grading"
                    value={gradingProgress || 0}
                    suffix="%"
                    valueColor="#D4A289"
                    accent={
                      <RingChart
                        pct={gradingProgress || 0}
                        color="#D4A289"
                        duration={statsDuration}
                      />
                    }
                    duration={statsDuration}
                  />
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <section className="rounded-2xl bg-panel ring-1 ring-line p-4 sm:p-5">
                    <div className="flex items-center justify-between mb-2">
                      <h3 className="text-sm font-semibold text-ink-0">Submissions</h3>
                      <span className="text-xs text-ink-3">Last 10 days</span>
                    </div>
                    <div className="h-[340px] sm:h-[380px]">
                      <SubmissionChart
                        recentRepositoryAssignments={recentRepositoryAssignments || []}
                      />
                    </div>
                  </section>
                  <Leaderboard students={leaderbord} />
                </div>

                <GradingTabsCard
                  gradingProgress={gradingProgressPerAssignment}
                  assistantsProgress={assistantsProgress}
                />
              </>
            );
          }}
        </Await>

        <Await resolve={analytics} errorElement={null}>
          {result => {
            if (!result) return null;
            const [assignments, taOps, cohort] = result;
            return (
              <>
                <AssignmentHeatmap rows={assignments} />

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <TAOpsTable rows={taOps} />
                  <AtRiskStudents
                    atRiskCount={cohort.atRiskCount}
                    students={cohort.atRiskStudents}
                  />
                </div>
              </>
            );
          }}
        </Await>
      </Suspense>
    </div>
  );
};

export default AdminDashboard;
