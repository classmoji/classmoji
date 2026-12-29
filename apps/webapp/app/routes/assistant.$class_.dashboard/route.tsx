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
import type { WeekEvent } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import WeekSummaryCard from '~/components/features/dashboard/daybook/WeekSummaryCard';
import DaybookSpine from '~/components/features/dashboard/daybook/DaybookSpine';
import type { ResourceLinkContext } from '~/components/features/calendar/ResourceLink';
import {
  buildCourseworkRows,
  buildWeekAndDaybookEvents,
  hasPastDueAssignment as computeHasPastDueAssignment,
  laterDaybookWindow,
  type DaybookCourseworkRow,
  type DaybookEvent,
} from '~/components/features/dashboard/daybook/daybook';
import { eventFetchWindow, startOfWeek } from '~/components/features/dashboard/daybook/week';
import type { WaitingUploadsItem } from '~/components/features/dashboard/daybook/weekSummaryShared';
import { fetchStaffRegradeRequests } from '~/components/features/dashboard/daybook/staffRegradeRequests.server';
import type { StaffRegradeRequestItem } from '~/components/features/dashboard/StaffRegradeRequestsPanel';
import type { RecentlyViewedItem } from '@classmoji/services';
import RecentlyViewedCard from '~/components/features/dashboard/RecentlyViewedCard';
import {
  generateAssistantWeekSummary,
  type AssistantRegradeRequestItem,
} from './assistantWeekSummary';
import GradingQueueCard, { type GradingQueueItem } from './GradingQueueCard';

interface DashboardData {
  serverToday: string;
  weekStart: string;
  weekEvents: WeekEvent[];
  daybookEvents: DaybookEvent[];
  /** Threaded to `DaybookSpine`'s content cards for their linked-materials row; no personal repo context (assistants have no repo of their own). */
  resourceContext: ResourceLinkContext;
  /** Every published assignment's due/opens dates, classroom-wide — the daybook's regular 'due'/'out' cards. */
  coursework: DaybookCourseworkRow[];
  queue: GradingQueueItem[];
  /** File uploads waiting for a grade, by assignment; the same for every assistant, less their own work. */
  waitingUploads: WaitingUploadsItem[];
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
  const pagesUrl = process.env.PAGES_URL || 'http://localhost:7100';
  const slidesUrl = process.env.SLIDES_URL || 'http://localhost:6500';
  const resourceContext: ResourceLinkContext = {
    classSlug: classSlug!,
    rolePrefix,
    pagesUrl,
    slidesUrl,
  };

  const dataPromise = (async (): Promise<DashboardData> => {
    // Read once for `fetchWindow` here and, only when the coursework dates
    // put a daybook row past it, once more for the remainder below.
    const fetchCalendar = ({ from, to }: ReturnType<typeof eventFetchWindow>) =>
      ClassmojiService.calendar
        .getClassroomCalendar(
          classroom.id,
          from.toDate(),
          to.toDate(),
          userId,
          false,
          false,
          // Matches assistant.$class_.calendar's own convention: assistants
          // see draft page/slide links (view-only), never forms management.
          { canSeeDrafts: true }
        )
        .catch(
          (): Awaited<ReturnType<typeof ClassmojiService.calendar.getClassroomCalendar>> => []
        );
    const [weekEventsRaw, assignedGraderItems, allAssignments, waitingHandIns] = await Promise.all([
      fetchCalendar(fetchWindow),
      ClassmojiService.gitRepoAssignmentGrader.findAssignedByGrader(userId, classroom.id),
      ClassmojiService.assignment.listForClassroom(classroom.id),
      ClassmojiService.assignmentSubmission.waitingForStaff(classroom.id, userId),
    ]);

    // Every submission assigned to this grader, and how many file uploads wait
    // for a grade (student data): recorded once read, before it is streamed.
    await recordView(request, gate, {
      resourceType: 'GIT_REPO_ASSIGNMENT',
      tool: 'web:dashboard.grading',
      data: { count: assignedGraderItems.length },
    });
    if (waitingHandIns.length > 0) {
      await recordView(request, gate, {
        resourceType: 'ASSIGNMENT_SUBMISSION',
        tool: 'web:dashboard.handins',
        data: { count: waitingHandIns.reduce((sum, a) => sum + a.waiting, 0) },
      });
    }
    const waitingUploads: WaitingUploadsItem[] = waitingHandIns.map(a => ({
      assignmentId: a.id,
      title: a.title,
      waiting: a.waiting,
      oldestSubmittedAt: a.oldestSubmittedAt,
      href: `/${rolePrefix}/${classSlug}/handins/${encodeURIComponent(a.id)}?from=dashboard`,
    }));

    const coursework: DaybookCourseworkRow[] = buildCourseworkRows(allAssignments, {
      rolePrefix,
      classSlug: classSlug!,
      serverNow,
    });

    // `fetchWindow` ends with next week; a deadline further out still gets a
    // daybook row, and that row needs its day's meetings too.
    const laterWindow = laterDaybookWindow(fetchWindow.to, coursework, [], serverNow);
    const laterEventsRaw = laterWindow ? await fetchCalendar(laterWindow) : [];
    const { weekEvents, daybookEvents } = buildWeekAndDaybookEvents(weekEventsRaw, laterEventsRaw);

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
          // Waiting since it was handed in; a row never closed (graded while
          // open) falls back to when it was made.
          lastTouchedAt: ra.closed_at ?? ra.created_at,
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
    const { recentlyViewed: recentlyViewedEnabled } =
      ClassmojiService.resourceView.resourceViewFlags(classroom.settings);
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
    const { regradeRequests, raw: allRequests } = await fetchStaffRegradeRequests(
      request,
      gate,
      classroom.id
    );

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
      .filter(
        r => r.git_repo_assignment_id && assignedRepoAssignmentIds.has(r.git_repo_assignment_id)
      )
      .map(r => ({ id: r.id, createdAt: r.created_at }));

    const hasPastDueAssignment = computeHasPastDueAssignment(allAssignments, serverNow);

    return {
      serverToday: serverNow.format('YYYY-MM-DD'),
      weekStart: weekStart.format('YYYY-MM-DD'),
      weekEvents,
      daybookEvents,
      resourceContext,
      coursework,
      queue,
      waitingUploads,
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
                weekStart={d.weekStart}
                serverToday={d.serverToday}
                generateSummary={now =>
                  generateAssistantWeekSummary(
                    d.queue.map(q => ({
                      repositoryAssignmentId: q.repositoryAssignmentId,
                      title: q.title,
                      lastTouchedAt: q.lastTouchedAt,
                    })),
                    d.waitingUploads,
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
                resourceContext={d.resourceContext}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 lg:gap-7 mt-3">
                <RecentlyViewedCard items={d.recentlyViewed} />
                <GradingQueueCard
                  queue={d.queue}
                  waitingUploads={d.waitingUploads}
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
