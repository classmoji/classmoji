import { studentsWithoutGit } from '@classmoji/utils';
import { Suspense, useState } from 'react';
import { Await, Link } from 'react-router';
import { Skeleton } from 'antd';
import dayjs from 'dayjs';

import type { Route } from './+types/route';
import { ClassmojiService, getGitProvider } from '@classmoji/services';
import { requireClassroomStaff } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import { requestImpersonator } from '@classmoji/auth/request-impersonator';
import { needsAttention } from '~/utils/gradingNeedsAttention';
import { BannerDismissButton, PageTitle } from '~/components';
import ActiveClassLimitNotice, {
  isOverActiveClassLimit,
} from '~/components/features/plan/ActiveClassLimitNotice';
import { IconAlertCircle } from '@tabler/icons-react';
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
  type DaybookUnpublishedItem,
} from '~/components/features/dashboard/daybook/daybook';
import { dayOf, eventFetchWindow, startOfWeek } from '~/components/features/dashboard/daybook/week';
import type { WaitingUploadsItem } from '~/components/features/dashboard/daybook/weekSummaryShared';
import { fetchStaffRegradeRequests } from '~/components/features/dashboard/daybook/staffRegradeRequests.server';
import type { StaffRegradeRequestItem } from '~/components/features/dashboard/StaffRegradeRequestsPanel';
import type { RecentlyEditedItem, RecentlyViewedItem } from '@classmoji/services';
import RecentlyViewedCard from '~/components/features/dashboard/RecentlyViewedCard';
import { generateStaffWeekSummary, type UnpublishedSoonItem } from './staffWeekSummary';
import GradingOverviewCard, { type GradingProgressItem } from './GradingOverviewCard';
import RecentContentCard from './RecentContentCard';

interface DashboardData {
  serverToday: string;
  weekStart: string;
  weekEvents: WeekEvent[];
  daybookEvents: DaybookEvent[];
  /** Threaded to `DaybookSpine`'s content cards for their linked-materials row: staff have no personal repo context, so unlike the student route's this carries no `repoAssignmentsByAssignmentId`/`gitOrgLogin`/`git`. */
  resourceContext: ResourceLinkContext;
  /** Every published assignment's due/opens dates, classroom-wide — the daybook's regular 'due'/'out' cards, for every teaching-team role. */
  coursework: DaybookCourseworkRow[];
  /** OWNER only; empty (not null, for the client's simpler prop shape) for TEACHER. */
  unpublishedSoon: DaybookUnpublishedItem[];
  gradingProgress: GradingProgressItem[];
  regradeRequests: StaffRegradeRequestItem[];
  recentlyViewed: RecentlyViewedItem[];
  /** OWNER only (the "Recently edited" tab); empty for TEACHER. */
  recentlyEdited: RecentlyEditedItem[];
  needsAttentionCount: number;
  /** File uploads waiting for a grade; null when they could not be read. */
  waitingUploads: WaitingUploadsItem[] | null;
  hasPastDueAssignment: boolean;
  regradeRequestsHref: string;
}

export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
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
  const rolePrefix = url.pathname.split('/')[1] || 'admin';
  const gradingHref = `/${rolePrefix}/${classSlug}/grading`;
  const regradeRequestsHref = `/${rolePrefix}/${classSlug}/regrade-requests`;
  const assignmentsHref = `/${rolePrefix}/${classSlug}/assignments`;
  const pagesUrl = process.env.PAGES_URL || 'http://localhost:7100';
  const slidesUrl = process.env.SLIDES_URL || 'http://localhost:6500';
  const resourceContext: ResourceLinkContext = { classSlug, rolePrefix, pagesUrl, slidesUrl };
  // Independent of recent_viewers_enabled (the "who else is viewing this"
  // presence feature, read by the /admin layout loader): this dashboard card
  // has its own flag, so turning one off never silences the other.
  const { recentlyViewed: recentlyViewedEnabled } = ClassmojiService.resourceView.resourceViewFlags(
    classroom.settings
  );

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
          // Matches admin.$class.calendar's own convention.
          { canManageForms: isOwner, canSeeDrafts: true }
        )
        .catch(
          (): Awaited<ReturnType<typeof ClassmojiService.calendar.getClassroomCalendar>> => []
        );
    const [
      weekEventsRaw,
      submissions,
      gradingProgressRaw,
      handInProgress,
      waitingHandIns,
      recentlyViewed,
      recentlyEdited,
    ] = await Promise.all([
      fetchCalendar(fetchWindow),
      ClassmojiService.gitRepoAssignment.findByClassroomId(classroom.id),
      ClassmojiService.helper.findClassroomGradingProgressPerAssignment(classroom.id),
      // File upload assignments with work handed in: counts only. A failed
      // read leaves them out, and the panel still shows the rest.
      ClassmojiService.assignmentSubmission
        .gradingProgressForStaff(classroom.id, userId)
        .catch((): { id: string; title: string; progress: number }[] => []),
      // Those still waiting for a grade, for the summary. A failed read is
      // null, so the summary does not say the grading is done.
      ClassmojiService.assignmentSubmission
        .waitingForStaff(classroom.id, userId)
        .catch((): null => null),
      // This viewer's own browsing history — not other people's data
      // outside View as, so no audit row there (Ship Runbook: "A user
      // reading their own state on a normal page load is not logged").
      // Under View as it genuinely is someone else's browsing history, and
      // is audited below, same as the page reader's own ticks/unlocks are.
      recentlyViewedEnabled
        ? ClassmojiService.resourceView.getRecentlyViewedByUser({
            userId,
            classroomId: classroom.id,
            rolePrefix,
            classSlug: classSlug!,
            pagesUrl,
            slidesUrl,
            // Owner/teacher: same canSeeDrafts precedent the calendar fetch above uses.
            includeDrafts: true,
          })
        : Promise.resolve([]),
      // Owner only: the "Recently edited" tab beside the same list above.
      // Shares the one recentlyViewedEnabled flag — one Recently
      // Viewed/Edited setting, not a second toggle for the second tab.
      isOwner && recentlyViewedEnabled
        ? ClassmojiService.resourceView.getRecentlyEditedByUser({
            userId,
            classroomId: classroom.id,
            rolePrefix,
            classSlug: classSlug!,
            pagesUrl,
            slidesUrl,
          })
        : Promise.resolve([]),
    ]);

    // Every submission (other people's data): recorded once read, before it
    // is streamed.
    await recordView(request, gate, {
      resourceType: 'GRADES',
      tool: 'web:dashboard.view',
      data: { submissions: submissions.length },
    });
    if (waitingHandIns && waitingHandIns.length > 0) {
      await recordView(request, gate, {
        resourceType: 'ASSIGNMENT_SUBMISSION',
        tool: 'web:dashboard.handins',
        data: { count: waitingHandIns.reduce((sum, a) => sum + a.waiting, 0) },
      });
    }
    const waitingUploads: WaitingUploadsItem[] | null =
      waitingHandIns &&
      waitingHandIns.map(a => ({
        assignmentId: a.id,
        title: a.title,
        waiting: a.waiting,
        oldestSubmittedAt: a.oldestSubmittedAt,
        href: `/${rolePrefix}/${classSlug}/handins/${encodeURIComponent(a.id)}?from=dashboard`,
      }));

    // Recently viewed/edited is the signed-in user's own state, so it is
    // audited only under View as — there, it is a staff read of someone
    // else's real browsing and editing history.
    if (await requestImpersonator(request)) {
      await recordView(request, gate, {
        resourceType: 'DASHBOARD',
        tool: 'web:dashboard.recently_viewed',
        data: { count: recentlyViewed.length, edited_count: recentlyEdited.length },
      });
    }

    // Every assignment, published or not — every teaching-team role needs
    // the published ones for the daybook's regular 'due'/'out' cards; only
    // OWNER needs the unpublished-and-due-soon ones below (teacher.$class
    // _.modules never re-exports the admin action, so only OWNER can publish
    // one).
    const allAssignments = await ClassmojiService.assignment.listForClassroom(classroom.id);

    const coursework: DaybookCourseworkRow[] = buildCourseworkRows(allAssignments, {
      rolePrefix,
      classSlug: classSlug!,
      serverNow,
    });

    // OWNER only: assignments still unpublished that are either due this
    // week, or (with no due date due this week) scheduled to open this week
    // — a class that's supposed to be live for students by a day that's
    // already arrived, in either sense, but isn't published yet.
    let unpublishedSoon: DaybookUnpublishedItem[] = [];
    if (isOwner) {
      const inWeek = (d: Date) =>
        !dayOf(d).isBefore(serverNow.startOf('day'), 'day') && !dayOf(d).isAfter(endOfWeek, 'day');
      unpublishedSoon = allAssignments
        .filter(a => !a.is_published)
        .map((a): DaybookUnpublishedItem | null => {
          if (a.student_deadline && inWeek(a.student_deadline)) {
            return {
              assignmentId: a.id,
              title: a.title,
              href: assignmentsHref,
              deadline: a.student_deadline,
              reason: 'due',
            };
          }
          if (a.release_at && inWeek(a.release_at)) {
            return {
              assignmentId: a.id,
              title: a.title,
              href: assignmentsHref,
              deadline: a.release_at,
              reason: 'opening',
            };
          }
          return null;
        })
        .filter((item): item is DaybookUnpublishedItem => item !== null);
    }

    // `fetchWindow` ends with next week; a deadline further out still gets a
    // daybook row, and that row needs its day's meetings too.
    const laterWindow = laterDaybookWindow(fetchWindow.to, coursework, unpublishedSoon, serverNow);
    const laterEventsRaw = laterWindow ? await fetchCalendar(laterWindow) : [];
    const { weekEvents, daybookEvents } = buildWeekAndDaybookEvents(weekEventsRaw, laterEventsRaw);

    const needsAttentionCount = submissions.filter(s =>
      needsAttention({
        status: s.status,
        grades: s.grades,
        assignment: { grader_deadline: s.assignment.grader_deadline },
      })
    ).length;

    const hasPastDueAssignment = computeHasPastDueAssignment(allAssignments, serverNow);

    const gradingProgress: GradingProgressItem[] = [
      ...gradingProgressRaw.map(a => ({
        assignmentId: a.id,
        title: a.title,
        progress: a.progress,
        type: 'REPO' as const,
        href: gradingHref,
      })),
      ...handInProgress.map(a => ({
        assignmentId: a.id,
        title: a.title,
        progress: a.progress,
        type: 'SUBMISSION' as const,
        href: `/${rolePrefix}/${classSlug}/handins/${a.id}`,
      })),
    ];

    const { regradeRequests } = await fetchStaffRegradeRequests(request, gate, classroom.id);

    return {
      serverToday: serverNow.format('YYYY-MM-DD'),
      weekStart: weekStart.format('YYYY-MM-DD'),
      weekEvents,
      daybookEvents,
      resourceContext,
      coursework,
      unpublishedSoon,
      gradingProgress,
      regradeRequests,
      recentlyViewed,
      recentlyEdited,
      needsAttentionCount,
      waitingUploads,
      hasPastDueAssignment,
      regradeRequestsHref,
    };
  })();

  return {
    classroomName: classroom.name,
    data: dataPromise,
    activeClassAllowance,
    githubOrganization,
    isOwner,
    gradingHref,
    regradeRequestsHref,
    assignmentsHref,
    // No student repositories: nothing here speaks of them or their grading queue.
    noRepos: studentsWithoutGit(classroom),
  };
};

const AdminDashboard = ({ loaderData, params }: Route.ComponentProps) => {
  const {
    classroomName,
    data,
    activeClassAllowance,
    githubOrganization,
    isOwner,
    gradingHref,
    regradeRequestsHref,
    assignmentsHref,
    noRepos,
  } = loaderData;
  const classSlug = params.class ?? '';
  const [bannerDismissed, setBannerDismissed] = useState(false);

  // `githubOrganization` is fetched ONLY when the app is installed, so with
  // no installation it is null and `undefined !== 'none'` used to be true —
  // never speak about the org's live state unless that state was actually
  // fetched (same reasoning the old loader's own comment gave for this check).
  const showReposBanner =
    !noRepos &&
    !bannerDismissed &&
    Boolean(githubOrganization) &&
    githubOrganization?.default_repository_permission !== 'none';

  return (
    <div className="min-h-full">
      <PageTitle className="mt-2 mb-4">This Week in {classroomName}</PageTitle>

      {activeClassAllowance && <ActiveClassLimitNotice allowance={activeClassAllowance} />}

      {showReposBanner && (
        <div className="cm-banner cm-banner-amber items-start! gap-3! rounded-xl! px-4! py-3! text-sm!">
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
          <BannerDismissButton
            onClick={() => setBannerDismissed(true)}
            className="hover:bg-black/5 dark:hover:bg-white/10"
          />
        </div>
      )}

      <Suspense fallback={<Skeleton active paragraph={{ rows: 8 }} />}>
        <Await resolve={data} errorElement={null}>
          {(d: DashboardData) => (
            <div className="flex flex-col gap-6 lg:gap-7">
              <WeekSummaryCard
                calendarEvents={d.weekEvents}
                weekStart={d.weekStart}
                serverToday={d.serverToday}
                generateSummary={now =>
                  generateStaffWeekSummary(
                    d.needsAttentionCount,
                    d.waitingUploads,
                    d.regradeRequests.length,
                    isOwner
                      ? d.unpublishedSoon.map((u): UnpublishedSoonItem => ({
                          assignmentId: u.assignmentId,
                          title: u.title,
                        }))
                      : null,
                    d.weekEvents,
                    d.daybookEvents,
                    gradingHref,
                    regradeRequestsHref,
                    assignmentsHref,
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
                unpublishedSoon={isOwner ? d.unpublishedSoon : []}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 lg:gap-7 mt-3">
                {isOwner ? (
                  <RecentContentCard edited={d.recentlyEdited} viewed={d.recentlyViewed} />
                ) : (
                  <RecentlyViewedCard items={d.recentlyViewed} />
                )}
                <GradingOverviewCard
                  gradingProgress={d.gradingProgress}
                  regradeRequests={d.regradeRequests}
                  noRepos={noRepos}
                />
              </div>
            </div>
          )}
        </Await>
      </Suspense>
    </div>
  );
};

export default AdminDashboard;
