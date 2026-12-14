import { Suspense, useState } from 'react';
import { Await, Link } from 'react-router';
import { Skeleton } from 'antd';
import dayjs from 'dayjs';

import type { Route } from './+types/route';
import { ClassmojiService, getGitProvider } from '@classmoji/services';
import { requireClassroomStaff } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import { needsAttention } from '~/utils/gradingNeedsAttention';
import { BannerDismissButton, PageTitle } from '~/components';
import InstallAppBanner from '~/components/features/InstallAppBanner';
import ActiveClassLimitNotice, {
  isOverActiveClassLimit,
} from '~/components/features/plan/ActiveClassLimitNotice';
import { IconAlertCircle } from '@tabler/icons-react';
import type { CalendarEventWithLinks } from '~/components/features/calendar/types';
import {
  resourcesForEvent,
  type CalendarResource,
} from '~/components/features/calendar/ResourceLink';
import type { WeekEvent, WeekOpening } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import WeekSummaryCard from '~/components/features/dashboard/daybook/WeekSummaryCard';
import DaybookSpine from '~/components/features/dashboard/daybook/DaybookSpine';
import type {
  DaybookCourseworkRow,
  DaybookEvent,
  DaybookUnpublishedItem,
} from '~/components/features/dashboard/daybook/daybook';
import { dayOf, eventFetchWindow, startOfWeek } from '~/components/features/dashboard/daybook/week';
import type { StaffRegradeRequestItem } from '~/components/features/dashboard/StaffRegradeRequestsPanel';
import { generateStaffWeekSummary, type UnpublishedSoonItem } from './staffWeekSummary';
import GradingOverviewCard, { type GradingProgressItem } from './GradingOverviewCard';
import StaffAndStudentsCard, {
  type AssistantProgressItem,
  type AtRiskStudentItem,
} from './StaffAndStudentsCard';

interface DashboardData {
  serverToday: string;
  weekStart: string;
  weekEvents: WeekEvent[];
  weekOpenings: WeekOpening[];
  daybookEvents: DaybookEvent[];
  draftResources: CalendarResource[];
  /** Every published assignment's due/opens dates, classroom-wide — the daybook's regular 'due'/'out' cards, for every teaching-team role. */
  coursework: DaybookCourseworkRow[];
  /** OWNER only; empty (not null, for the client's simpler prop shape) for TEACHER. */
  unpublishedSoon: DaybookUnpublishedItem[];
  gradingProgress: GradingProgressItem[];
  regradeRequests: StaffRegradeRequestItem[];
  assistants: AssistantProgressItem[];
  atRiskStudents: AtRiskStudentItem[];
  needsAttentionCount: number;
  regradeRequestsHref: string;
}

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug } = params;

  // Staff-only (OWNER or TEACHER), not the wider teaching team: this loader's
  // data (classroom-wide at-risk students, every assistant's grading
  // progress) is exactly what the assistant's own dedicated
  // assistant.$class_.dashboard loader deliberately withholds from them, so
  // ASSISTANT must not reach it through either prefix. requireClassroomStaff
  // is the same gate teacher.$class_.staff, teacher.$class_.students_.$login
  // and teacher.$class_.grades already use for re-exporting similarly
  // sensitive admin data under /teacher — matched here for the same reason,
  // not requireClassroomTeachingTeam (which admits ASSISTANT and would let
  // them reach this data via /teacher/:class/dashboard; the /admin namespace
  // layout's OWNER-only browsing gate has no bearing on that URL).
  const gate = await requireClassroomStaff(request, classSlug!, {
    resourceType: 'DASHBOARD',
    action: 'view_dashboard',
  });
  const { userId, classroom, membership } = gate;
  const isOwner = membership?.role === 'OWNER';

  if (!classroom) {
    throw new Response('Classroom not found', { status: 404 });
  }

  // The over-limit notice: only for the class's plan owner, and only on a
  // class that counts against them. Co-owners never see it.
  let activeClassAllowance = null;
  if (isOwner && (await ClassmojiService.planOwner.effectivePlanOwnerId(classroom.id)) === userId) {
    const allowance = await ClassmojiService.classroomLifecycle.allowanceFor(userId);
    if (isOverActiveClassLimit(allowance) && allowance.active.some(c => c.id === classroom.id)) {
      activeClassAllowance = { limit: allowance.limit, active: allowance.active };
    }
  }

  const gitOrgLogin = classroom.git_organization?.login;
  let githubOrganization = null;
  if (isOwner && gitOrgLogin && classroom.git_organization?.github_installation_id) {
    try {
      const gitProvider = getGitProvider(classroom.git_organization);
      githubOrganization = await gitProvider.getOrganization(gitOrgLogin);
    } catch {
      // GitHub API unavailable; ignore for banner.
    }
  }

  const serverNow = dayjs();
  const weekStart = startOfWeek(serverNow);
  const endOfWeek = weekStart.add(6, 'day').endOf('day');
  const fetchWindow = eventFetchWindow(serverNow);
  const rolePrefix = new URL(request.url).pathname.split('/')[1] || 'admin';
  const gradingHref = `/${rolePrefix}/${classSlug}/grading`;
  const regradeRequestsHref = `/${rolePrefix}/${classSlug}/regrade-requests`;
  const assignmentsHref = `/${rolePrefix}/${classSlug}/assignments`;

  const dataPromise = (async (): Promise<DashboardData> => {
    const [weekEventsRaw, submissions, gradingProgressRaw, assistantsProgress, cohort, modules] =
      await Promise.all([
        ClassmojiService.calendar
          .getClassroomCalendar(
            classroom.id,
            fetchWindow.from.toDate(),
            fetchWindow.to.toDate(),
            userId,
            false,
            false,
            // Matches admin.$class.calendar's own convention.
            { canManageForms: isOwner, canSeeDrafts: true }
          )
          .catch(
            (): Awaited<ReturnType<typeof ClassmojiService.calendar.getClassroomCalendar>> => []
          ),
        ClassmojiService.gitRepoAssignment.findByClassroomId(classroom.id),
        ClassmojiService.helper.findClassroomGradingProgressPerAssignment(classroom.id),
        ClassmojiService.gitRepoAssignmentGrader.findGradersProgress(classroom.id),
        ClassmojiService.dashboard.cohortOverview(classroom.id).catch(() => null),
        ClassmojiService.module.listModuleContentsForClassroom(classroom.id),
      ]);

    // Every submission and assistant's progress (other people's data):
    // recorded once read, before it is streamed.
    await recordView(request, gate, {
      resourceType: 'GRADES',
      tool: 'web:dashboard.view',
      data: {
        submissions: submissions.length,
        graders: assistantsProgress.length,
        at_risk: cohort?.atRiskCount ?? 0,
      },
    });

    const weekEvents: WeekEvent[] = weekEventsRaw.map(e => ({
      id: String(e.id),
      title: String(e.title),
      start_time: e.start_time,
      event_type: e.event_type ?? null,
      is_deadline: 'is_deadline' in e ? Boolean(e.is_deadline) : false,
    }));
    const daybookEvents: DaybookEvent[] = weekEventsRaw.map(e => ({
      id: String(e.id),
      title: String(e.title),
      start_time: e.start_time,
      end_time: e.end_time ?? null,
      event_type: e.event_type ?? '',
      location: 'location' in e ? (e.location ?? null) : null,
      resources: resourcesForEvent(e as CalendarEventWithLinks),
    }));

    // Draft pages/slides not tied to any calendar event — every
    // teaching-team role gets this (editable for OWNER/TEACHER here, but the
    // same read regardless of role; ResourceLink itself draws the view/edit
    // line).
    const draftResources: CalendarResource[] = modules
      .flatMap(m => m.items)
      .flatMap((item): CalendarResource[] => {
        if (item.item_type === 'PAGE' && item.page?.is_draft) {
          return [{ kind: 'page', id: item.page.id, title: item.page.title, is_draft: true }];
        }
        if (item.item_type === 'SLIDE' && item.slide?.is_draft) {
          return [{ kind: 'slide', id: item.slide.id, title: item.slide.title, is_draft: true }];
        }
        return [];
      })
      .slice(0, 8);

    // Every assignment, published or not — every teaching-team role needs
    // the published ones for the daybook's regular 'due'/'out' cards; only
    // OWNER needs the unpublished-and-due-soon ones below (teacher.$class
    // _.modules never re-exports the admin action, so only OWNER can publish
    // one).
    const allAssignments = await ClassmojiService.assignment.listForClassroom(classroom.id);

    // Classroom-wide, forward-looking only (buildDaybook drops anything
    // before today and caps the row count) — same unbounded shape the
    // student dashboard's own coursework list uses. No single student's
    // completion to report here, so `done` is left out (DaybookSpine then
    // renders the card with no completion pill).
    const coursework: DaybookCourseworkRow[] = allAssignments
      .filter(a => a.is_published)
      .map(a => ({
        assignmentId: a.id,
        title: a.title,
        href: `/${rolePrefix}/${classSlug}/assignments/${a.id}`,
        deadline: a.student_deadline,
        status: a.release_at && dayjs(a.release_at).isAfter(serverNow) ? 'SCHEDULED' : null,
        opensAt: a.release_at,
      }));

    // OWNER only: assignments due this week that are still unpublished.
    let unpublishedSoon: DaybookUnpublishedItem[] = [];
    if (isOwner) {
      unpublishedSoon = allAssignments
        .filter(
          a =>
            !a.is_published &&
            a.student_deadline &&
            !dayOf(a.student_deadline).isBefore(serverNow.startOf('day'), 'day') &&
            !dayOf(a.student_deadline).isAfter(endOfWeek, 'day')
        )
        .map(a => ({
          assignmentId: a.id,
          title: a.title,
          href: assignmentsHref,
          deadline: a.student_deadline!,
        }));
    }

    const needsAttentionCount = submissions.filter(s =>
      needsAttention({
        status: s.status,
        grades: s.grades,
        assignment: { grader_deadline: s.assignment.grader_deadline },
      })
    ).length;

    const gradingProgress: GradingProgressItem[] = gradingProgressRaw.map(a => ({
      assignmentId: a.id,
      title: a.title,
      progress: a.progress,
    }));

    const assistants: AssistantProgressItem[] = assistantsProgress.map(a => ({
      id: a.id,
      name: a.name,
      login: a.login,
      image: a.image,
      progress: a.progress,
    }));

    const atRiskStudents: AtRiskStudentItem[] = (cohort?.atRiskStudents ?? []).map(s => ({
      userId: s.userId,
      name: s.name,
      login: s.login,
      image: s.image,
      missedDeadlines: s.missedDeadlines,
      href: `/${rolePrefix}/${classSlug}/students/${encodeURIComponent(s.login)}`,
    }));

    // Classroom-wide open regrade requests.
    const allRequests = await ClassmojiService.regradeRequest.findManyForDisplay(classroom.id, {
      status: 'IN_REVIEW',
    });
    await recordView(request, gate, {
      resourceType: 'REGRADE_REQUEST',
      tool: 'web:dashboard.regrade_requests',
      data: { count: allRequests.length },
    });
    const regradeRequests: StaffRegradeRequestItem[] = allRequests.map(r => ({
      id: r.id,
      kind: r.quiz_attempt ? 'QUIZ' : 'REPO',
      assignmentTitle: r.quiz_attempt
        ? (r.quiz_attempt.quiz.name ?? 'Quiz')
        : (r.git_repo_assignment?.assignment?.title ?? 'Assignment'),
      attemptNumber: r.quiz_attempt?.attempt_number ?? null,
      status: r.status,
      createdAt: r.created_at,
      studentName: r.student?.name ?? null,
    }));

    return {
      serverToday: serverNow.format('YYYY-MM-DD'),
      weekStart: weekStart.format('YYYY-MM-DD'),
      weekEvents,
      weekOpenings: [],
      daybookEvents,
      draftResources,
      coursework,
      unpublishedSoon,
      gradingProgress,
      regradeRequests,
      assistants,
      atRiskStudents,
      needsAttentionCount,
      regradeRequestsHref,
    };
  })();

  return {
    classroomName: classroom.name,
    data: dataPromise,
    activeClassAllowance,
    githubOrganization,
    // Just-in-time install prompt: imported classrooms have no app
    // installation (github_installation_id is null) and aren't the example sandbox.
    appInstalled: Boolean(classroom.git_organization?.github_installation_id),
    isExample: classroom.is_example,
    gitOrgLogin: classroom.git_organization?.login ?? null,
    gitProvider: classroom.git_organization?.provider ?? null,
    githubAppName: process.env.GITHUB_APP_NAME,
    isOwner,
    gradingHref,
    regradeRequestsHref,
    assignmentsHref,
  };
};

const AdminDashboard = ({ loaderData, params }: Route.ComponentProps) => {
  const {
    classroomName,
    data,
    activeClassAllowance,
    githubOrganization,
    appInstalled,
    isExample,
    gitOrgLogin,
    gitProvider,
    githubAppName,
    isOwner,
    gradingHref,
    regradeRequestsHref,
    assignmentsHref,
  } = loaderData;
  const classSlug = params.class ?? '';
  const [bannerDismissed, setBannerDismissed] = useState(false);

  // `githubOrganization` is fetched ONLY when the app is installed, so with
  // no installation it is null and `undefined !== 'none'` used to be true —
  // never speak about the org's live state unless that state was actually
  // fetched (same reasoning the old loader's own comment gave for this check).
  const showReposBanner =
    !bannerDismissed &&
    Boolean(githubOrganization) &&
    githubOrganization?.default_repository_permission !== 'none';

  return (
    <div className="min-h-full">
      <PageTitle className="mt-2 mb-4">This Week in {classroomName}</PageTitle>

      {activeClassAllowance && <ActiveClassLimitNotice allowance={activeClassAllowance} />}

      {isOwner && !appInstalled && !isExample && gitOrgLogin && gitProvider === 'GITHUB' && (
        <InstallAppBanner orgLogin={gitOrgLogin} githubAppName={githubAppName} classSlug={classSlug} />
      )}

      {showReposBanner && (
        <div className="flex items-start gap-3 rounded-xl bg-[#FEF3EC] dark:bg-amber-900/20 border border-[#F4D8C5] dark:border-amber-800/40 px-4 py-3 text-sm text-[#8a5b3a] dark:text-amber-200">
          <IconAlertCircle size={18} className="shrink-0 mt-0.5" />
          <div className="flex-1">
            Students can see each other&apos;s repositories.{' '}
            <Link
              to={`/admin/${classSlug}/settings/repos`}
              className="font-semibold text-ink-1 underline underline-offset-2 hover:text-ink-0"
            >
              Go to Settings
            </Link>{' '}
            to disable.
          </div>
          <BannerDismissButton onClick={() => setBannerDismissed(true)} className="hover:bg-black/5 dark:hover:bg-white/10" />
        </div>
      )}

      <Suspense fallback={<Skeleton active paragraph={{ rows: 8 }} />}>
        <Await resolve={data} errorElement={null}>
          {(d: DashboardData) => (
            <div className="flex flex-col gap-6 lg:gap-7">
              <WeekSummaryCard
                calendarEvents={d.weekEvents}
                weekOpenings={d.weekOpenings}
                weekStart={d.weekStart}
                serverToday={d.serverToday}
                generateSummary={now =>
                  generateStaffWeekSummary(
                    d.needsAttentionCount,
                    d.regradeRequests.length,
                    isOwner
                      ? d.unpublishedSoon.map(
                          (u): UnpublishedSoonItem => ({ assignmentId: u.assignmentId, title: u.title })
                        )
                      : null,
                    d.weekEvents,
                    gradingHref,
                    regradeRequestsHref,
                    assignmentsHref,
                    now
                  )
                }
              />
              <DaybookSpine
                coursework={d.coursework}
                events={d.daybookEvents}
                repositories={[]}
                isRepoOnly={false}
                serverToday={d.serverToday}
                draftResources={d.draftResources}
                unpublishedSoon={isOwner ? d.unpublishedSoon : []}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 lg:gap-7 mt-3">
                <GradingOverviewCard
                  gradingProgress={d.gradingProgress}
                  regradeRequests={d.regradeRequests}
                  gradingHref={gradingHref}
                />
                <StaffAndStudentsCard assistants={d.assistants} atRiskStudents={d.atRiskStudents} />
              </div>
            </div>
          )}
        </Await>
      </Suspense>
    </div>
  );
};

export default AdminDashboard;
