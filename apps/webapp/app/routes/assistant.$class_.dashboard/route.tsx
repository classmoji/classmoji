import { Suspense } from 'react';
import { Await, useParams } from 'react-router';
import { Skeleton } from 'antd';

import type { Route } from './+types/route';
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import PageTitle from '~/components/ui/display/PageTitle';
import { useGitWeb } from '~/hooks/useGitWeb';
import InstallAppBanner from '~/components/features/InstallAppBanner';
import { Panel } from '@classmoji/ui-components';
import GradingTabsCard from '../admin.$class.dashboard/GradingTabsCard';
import {
  MyDayQueue,
  ThroughputSparkline,
  StreakBadge,
  OwnVsClassHistogram,
} from '~/components/features/dashboard';

export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const { class: classSlug } = params;
  // Named so a denial is identifiable. Without options this gate logs the
  // default 'TEACHING_RESOURCE'/'access', which every teaching-team route in
  // the app shares — so the row says someone was refused something, somewhere.
  // This loader is served under both /assistant and /teacher (which re-exports
  // it), and the name describes the resource, not the prefix, so it is right
  // for both consumers.
  const gate = await requireClassroomTeachingTeam(request, classSlug!, {
    resourceType: 'STAFF_DASHBOARD',
    action: 'view_dashboard',
  });
  const { userId, classroom, membership } = gate;

  const cockpitPromise = Promise.all([
    ClassmojiService.taDashboard.overdueQueue(userId, classroom.id),
    ClassmojiService.taDashboard.personalThroughput(userId, classroom.id),
    ClassmojiService.taDashboard.gradingStreak(userId, classroom.id),
    ClassmojiService.taDashboard.personalGradeDistribution(userId, classroom.id),
  ]).catch(() => null);

  return {
    data: Promise.all([
      ClassmojiService.gitRepoAssignmentGrader.findAssignedByGrader(userId, classroom.id),
      ClassmojiService.gitRepoAssignment.findByClassroomId(classroom.id),
      ClassmojiService.helper.findClassroomGradingProgressPerAssignment(classroom.id),
      ClassmojiService.gitRepoAssignmentGrader.findGradersProgress(classroom.id),
    ]).then(async data => {
      // Every submission in the classroom (the grading queue's row, as the
      // grading page and the MCP's grading-queue write it): recorded once the
      // data is read, before it is streamed.
      await recordView(request, gate, {
        resourceType: 'GIT_REPO_ASSIGNMENT',
        tool: 'web:dashboard.grading',
        data: { count: data[1].length },
      });
      return data;
    }),
    cockpit: cockpitPromise,
    // Teachers cannot browse /admin (that namespace is owner-only), so this is
    // the only dashboard where a teacher can be shown that their classroom's
    // GitHub App is missing. Assistants get the same loader and must NOT see it:
    // they can neither install the app on the org nor pass the repair gate.
    role: membership?.role ?? null,
    appInstalled: Boolean(classroom.git_organization?.github_installation_id),
    isExample: classroom.is_example,
    gitOrgLogin: classroom.git_organization?.login ?? null,
    gitProvider: classroom.git_organization?.provider ?? null,
    githubAppName: process.env.GITHUB_APP_NAME,
  };
};

interface StatItemProps {
  label: string;
  value: string | number;
  subtitle?: string;
  valueColor?: string;
}

const StatItem = ({ label, value, subtitle, valueColor }: StatItemProps) => (
  <Panel className="min-w-0 flex items-start justify-between gap-3 px-4 sm:px-5 py-4">
    <div className="min-w-0">
      <div className="text-xs font-medium text-ink-3">{label}</div>
      <div
        className="mt-1 text-2xl sm:text-3xl font-semibold tracking-tight leading-tight"
        style={valueColor ? { color: valueColor } : undefined}
      >
        {value}
      </div>
      {subtitle && <div className="mt-0.5 text-xs text-ink-3 truncate">{subtitle}</div>}
    </div>
  </Panel>
);

const AssistantDashboard = ({ loaderData }: Route.ComponentProps) => {
  const { data, cockpit, role, appInstalled, isExample, gitOrgLogin, gitProvider, githubAppName } =
    loaderData;
  const { class: classSlug } = useParams();
  const { terms } = useGitWeb();

  // Owners land here too when they browse under /teacher; assistants never
  // see it (they can't pass the repair gate).
  const showInstallBanner =
    (role === 'TEACHER' || role === 'OWNER') &&
    !appInstalled &&
    !isExample &&
    Boolean(gitOrgLogin) &&
    gitProvider === 'GITHUB';

  return (
    <div className="min-h-full flex flex-col gap-4">
      <PageTitle className="mt-2 mb-1">Dashboard</PageTitle>

      {showInstallBanner && (
        <InstallAppBanner
          orgLogin={gitOrgLogin!}
          githubAppName={githubAppName}
          classSlug={classSlug!}
        />
      )}

      {/* One boundary for both, so the dashboard appears in its final layout:
          the cockpit queries usually finish first, and in a boundary of their
          own they rendered under the short stats skeleton, then got shoved down
          when the taller stats section arrived. */}
      <Suspense
        fallback={
          <>
            <Skeleton active />
            <Skeleton active paragraph={{ rows: 4 }} />
          </>
        }
      >
        <Await resolve={data} errorElement={null}>
          {(resolved: unknown) => {
            const [assignments, repoAssignments, gradingProgress, assistantsProgress] =
              resolved as [
                Array<{ git_repo_assignment?: { grades?: unknown[] }; [key: string]: unknown }>,
                unknown[],
                Array<{
                  id?: string;
                  title: string;
                  progress: number;
                  student_deadline: string;
                  [key: string]: unknown;
                }>,
                Array<{ id: string; login: string; name: string | null; progress: number }>,
              ];
            const numUngradedAssignments = assignments.filter(
              a => a.git_repo_assignment?.grades?.length === 0
            ).length;
            const totalClass = repoAssignments?.length ?? 0;
            const myAssigned = assignments?.length ?? 0;
            const myGraded = myAssigned - numUngradedAssignments;

            const ungradedSubtitle =
              myAssigned > 0 ? `${myGraded} of ${myAssigned} graded` : 'nothing assigned yet';

            return (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <StatItem
                    label="Class assignments"
                    value={totalClass}
                    subtitle={totalClass === 1 ? terms.repo : terms.repos}
                  />
                  <StatItem
                    label="My assigned"
                    value={myAssigned}
                    valueColor="#619462"
                    subtitle={myAssigned === 1 ? terms.repo : terms.repos}
                  />
                  <StatItem
                    label="My ungraded"
                    value={numUngradedAssignments}
                    valueColor={numUngradedAssignments > 0 ? '#D4A289' : undefined}
                    subtitle={ungradedSubtitle}
                  />
                </div>

                <GradingTabsCard
                  gradingProgress={gradingProgress}
                  assistantsProgress={assistantsProgress}
                />
              </>
            );
          }}
        </Await>

        <Await resolve={cockpit} errorElement={null}>
          {result => {
            if (!result) return null;
            const [queue, throughput, streak, distribution] = result;
            return (
              <>
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                  <div className="lg:col-span-2">
                    <MyDayQueue queue={queue} />
                  </div>
                  <StreakBadge days={streak.days} lastGradedAt={streak.lastGradedAt} />
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <ThroughputSparkline data={throughput} />
                  <OwnVsClassHistogram
                    yours={distribution.yours}
                    classroom={distribution.classroom}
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

export default AssistantDashboard;
