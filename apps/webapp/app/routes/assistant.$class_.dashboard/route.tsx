import { Suspense } from 'react';
import { Await } from 'react-router';
import { Skeleton } from 'antd';
import dayjs from 'dayjs';

import type { Route } from './+types/route';
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import { requestImpersonator } from '@classmoji/auth/request-impersonator';
import PageTitle from '~/components/ui/display/PageTitle';
import { needsAttention } from '~/utils/gradingNeedsAttention';
import type { CalendarEventWithLinks } from '~/components/features/calendar/types';
import {
  resourcesForEvent,
  type CalendarResource,
} from '~/components/features/calendar/ResourceLink';
import type { WeekEvent, WeekOpening } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import WeekSummaryCard from '~/components/features/dashboard/daybook/WeekSummaryCard';
import DaybookSpine from '~/components/features/dashboard/daybook/DaybookSpine';
import {
  buildCourseworkRows,
  buildDraftResources,
  type DaybookCourseworkRow,
  type DaybookEvent,
} from '~/components/features/dashboard/daybook/daybook';
import { eventFetchWindow, startOfWeek } from '~/components/features/dashboard/daybook/week';
import type { StaffRegradeRequestItem } from '~/components/features/dashboard/StaffRegradeRequestsPanel';
import type { RecentlyViewedItem } from '@classmoji/services';
import RecentlyViewedCard from '~/components/features/dashboard/RecentlyViewedCard';
import { generateAssistantWeekSummary, type AssistantRegradeRequestItem } from './assistantWeekSummary';
import GradingQueueCard, { type GradingQueueItem } from './GradingQueueCard';

interface DashboardData {
  serverToday: string;
  weekStart: string;
  weekEvents: WeekEvent[];
  weekOpenings: WeekOpening[];
  daybookEvents: DaybookEvent[];
  draftResources: CalendarResource[];
  /** Every published assignment's due/opens dates, classroom-wide — the daybook's regular 'due'/'out' cards. */
  coursework: DaybookCourseworkRow[];
  queue: GradingQueueItem[];
  recentlyViewed: RecentlyViewedItem[];
  regradeRequests: StaffRegradeRequestItem[];
  /** Open regrade requests on this grader's own assigned repo assignments only — a quiz request has no assigned grader, so none ever land here (see `ownOpenRegradeRequests`'s own comment). */
  ownOpenRegradeRequests: AssistantRegradeRequestItem[];
  hasPastDueAssignment: boolean;
}

export const loader = async ({ request, params, url }: Route.LoaderArgs) => {
  const { class: classSlug } = params;
  // Named so a denial is identifiable. Without options this gate logs the
  // default 'TEACHING_RESOURCE'/'access', which every teaching-team route in
  // the app shares — so the row says someone was refused something, somewhere.
  // Served under /assistant and /teacher alike (the owner/teacher dashboard is
  // its own route, admin.$class.dashboard — a teacher's own landing page
  // stays here only when they browse /assistant directly, which is rare).
  const gate = await requireClassroomTeachingTeam(request, classSlug!, {
    resourceType: 'STAFF_DASHBOARD',
    action: 'view_dashboard',
  });
  const { userId, classroom } = gate;

  const serverNow = dayjs();
  const weekStart = startOfWeek(serverNow);
  const fetchWindow = eventFetchWindow(serverNow);
  // Served under /assistant and /teacher alike — the real prefix the request
  // came in on, never hardcoded, so a teacher's links stay under /teacher.
  const rolePrefix = url.pathname.split('/')[1] || 'assistant';
  const gradingHref = `/${rolePrefix}/${classSlug}/grading`;
  const regradeRequestsHref = `/${rolePrefix}/${classSlug}/regrade-requests`;

  const dataPromise = (async (): Promise<DashboardData> => {
    const [weekEventsRaw, assignedGraderItems, allAssignments] = await Promise.all([
      ClassmojiService.calendar
        .getClassroomCalendar(
          classroom.id,
          fetchWindow.from.toDate(),
          fetchWindow.to.toDate(),
          userId,
          false,
          false,
          // Matches assistant.$class_.calendar's own convention: assistants
          // see draft page/slide links (view-only), never forms management.
          { canSeeDrafts: true }
        )
        .catch((): Awaited<ReturnType<typeof ClassmojiService.calendar.getClassroomCalendar>> => []),
      ClassmojiService.gitRepoAssignmentGrader.findAssignedByGrader(userId, classroom.id),
      ClassmojiService.assignment.listForClassroom(classroom.id),
    ]);

    // Every submission assigned to this grader (student data): recorded once
    // read, before it is streamed.
    await recordView(request, gate, {
      resourceType: 'GIT_REPO_ASSIGNMENT',
      tool: 'web:dashboard.grading',
      data: { count: assignedGraderItems.length },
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
    // teaching-team role gets this (view-only here; editable for OWNER/
    // TEACHER), since it's pure discovery, not a new capability.
    const modules = await ClassmojiService.module.listModuleContentsForClassroom(classroom.id);
    const draftResources: CalendarResource[] = buildDraftResources(modules);

    const coursework: DaybookCourseworkRow[] = buildCourseworkRows(allAssignments, {
      rolePrefix,
      classSlug: classSlug!,
      serverNow,
    });

    // This grader's own queue: needs-attention submissions assigned to them.
    const queue: GradingQueueItem[] = assignedGraderItems
      .filter(item =>
        needsAttention({
          status: item.git_repo_assignment.status,
          grades: item.git_repo_assignment.grades,
          assignment: { grader_deadline: item.git_repo_assignment.assignment.grader_deadline },
        })
      )
      .map(item => {
        const ra = item.git_repo_assignment;
        return {
          repositoryAssignmentId: ra.id,
          title: ra.assignment.title,
          studentName: ra.git_repo.student?.name ?? ra.git_repo.team?.name ?? null,
          lastTouchedAt: ra.created_at,
        };
      });

    // This viewer's own browsing history — not other people's data outside
    // View as, so no audit row there (Ship Runbook: "A user reading their
    // own state on a normal page load is not logged"). Under View as it
    // genuinely is someone else's browsing history, and is audited below,
    // same as the page reader's own ticks/unlocks are.
    //
    // Independent of recent_viewers_enabled (the "who else is viewing this"
    // presence feature, read by the /assistant layout loader): this
    // dashboard card has its own flag, so turning one off never silences
    // the other.
    const { recentlyViewed: recentlyViewedEnabled } = ClassmojiService.resourceView.resourceViewFlags(
      classroom.settings
    );
    const recentlyViewed = recentlyViewedEnabled
      ? await ClassmojiService.resourceView.getRecentlyViewedByUser({
          userId,
          classroomId: classroom.id,
          rolePrefix,
          classSlug: classSlug!,
          pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
          slidesUrl: process.env.SLIDES_URL || 'http://localhost:6500',
          // Same canSeeDrafts precedent the calendar fetch above uses.
          includeDrafts: true,
        })
      : [];
    if (await requestImpersonator(request)) {
      await recordView(request, gate, {
        resourceType: 'DASHBOARD',
        tool: 'web:dashboard.recently_viewed',
        data: { count: recentlyViewed.length },
      });
    }

    // Classroom-wide open regrade requests — the same scope every teaching-
    // team role already sees on the dedicated regrade-requests page.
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

    // This grader's own open regrade requests — a REPO request on an
    // assignment they're an assigned grader for. A quiz request has no
    // assigned-grader concept at all (no `GitRepoAssignmentGrader`-style
    // row), so it never narrows to one assistant and is left out here; it
    // still counts in `regradeRequests` above, for the panel every teaching-
    // team role sees. Powers both the week-summary's "on your assignments"
    // callout and the "all caught up" suppression below — a grader isn't
    // caught up while a request of their own is still open.
    const assignedRepoAssignmentIds = new Set(
      assignedGraderItems.map(item => item.git_repo_assignment.id)
    );
    const ownOpenRegradeRequests: AssistantRegradeRequestItem[] = allRequests
      .filter(r => r.git_repo_assignment_id && assignedRepoAssignmentIds.has(r.git_repo_assignment_id))
      .map(r => ({ id: r.id, createdAt: r.created_at }));

    // Whether the "all caught up" clause can claim anything — a published
    // assignment's deadline has already passed, so there was something to
    // grade at all (an empty queue before any deadline has nothing to be
    // "caught up" on).
    const hasPastDueAssignment = allAssignments.some(
      a => a.is_published && a.student_deadline && dayjs(a.student_deadline).isBefore(serverNow)
    );

    return {
      serverToday: serverNow.format('YYYY-MM-DD'),
      weekStart: weekStart.format('YYYY-MM-DD'),
      weekEvents,
      weekOpenings: [],
      daybookEvents,
      draftResources,
      coursework,
      queue,
      recentlyViewed,
      regradeRequests,
      ownOpenRegradeRequests,
      hasPastDueAssignment,
    };
  })();

  return {
    classroomName: classroom.name,
    data: dataPromise,
    gradingHref,
    regradeRequestsHref,
  };
};

const AssistantDashboard = ({ loaderData }: Route.ComponentProps) => {
  const { classroomName, data, gradingHref, regradeRequestsHref } = loaderData;

  return (
    <div className="min-h-full">
      <PageTitle className="mt-2 mb-4">This Week in {classroomName}</PageTitle>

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
                  generateAssistantWeekSummary(
                    d.queue.map(q => ({
                      repositoryAssignmentId: q.repositoryAssignmentId,
                      title: q.title,
                      lastTouchedAt: q.lastTouchedAt,
                    })),
                    d.ownOpenRegradeRequests,
                    d.weekEvents,
                    gradingHref,
                    regradeRequestsHref,
                    d.hasPastDueAssignment,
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
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 lg:gap-7 mt-3">
                <RecentlyViewedCard items={d.recentlyViewed} />
                <GradingQueueCard
                  queue={d.queue}
                  regradeRequests={d.regradeRequests}
                  gradingHref={gradingHref}
                />
              </div>
            </div>
          )}
        </Await>
      </Suspense>
    </div>
  );
};

export default AssistantDashboard;
