import { Suspense } from 'react';
import { gitContextFor, gitWeb } from '~/utils/gitWeb';
import { Await } from 'react-router';
import { Skeleton } from 'antd';
import dayjs from 'dayjs';
import {
  ClassmojiService,
  type CourseworkAssignment,
  type RecentlyViewedItem,
  type StudentCourseworkRow,
} from '@classmoji/services';
import RecentlyViewedCard from '~/components/features/dashboard/RecentlyViewedCard';
import type { Route } from './+types/route';
import { assertClassroomAccess } from '~/utils/helpers';
import { recordView } from '~/utils/viewAudit.server';
import { requestImpersonator } from '@classmoji/auth/request-impersonator';
import { loadQuizzesVisible } from '~/utils/classroomProFlag.server';
import PageTitle from '~/components/ui/display/PageTitle';
import { retagNavFrom } from '~/utils/navFrom';
import { retagPagesBackLink } from '~/utils/pagesBackLink';
import type { ResourceLinkContext } from '~/components/features/calendar/ResourceLink';
import type { WeekEvent } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import WeekSummaryCard from '~/components/features/dashboard/daybook/WeekSummaryCard';
import { generateWeekSummary } from '~/components/features/dashboard/daybook/weekSummary';
import type {
  NeedsTeamItem,
  RecentlyGradedItem,
} from '~/components/features/dashboard/daybook/weekSummary';
import DaybookSpine from '~/components/features/dashboard/daybook/DaybookSpine';
import {
  buildWeekAndDaybookEvents,
  laterDaybookWindow,
  type DaybookEvent,
} from '~/components/features/dashboard/daybook/daybook';
import { eventFetchWindow, startOfWeek } from '~/components/features/dashboard/daybook/week';
import FeedbackResubmitCard, { type FeedbackItem, type ResubmitItem } from './FeedbackResubmitCard';
import { teamHref, type DashboardRepoRow, type SelfFormedNeedsTeam } from './ReposTeamCard';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import { withRepoAccess, type WithRepoAccess } from '~/utils/repoAccess';

interface DashboardData {
  /** The server's "today", `YYYY-MM-DD`; only the first-render frame (see DaybookSpine/WeekSummaryCard). */
  serverToday: string;
  /** A plain date, which dayjs parses as local midnight on either side — the week strip's first-render frame. */
  weekStart: string;
  weekEvents: WeekEvent[];
  /** Forward-looking meeting/assessment events, with their linked materials, for the daybook spine. */
  daybookEvents: DaybookEvent[];
  /** Every assignment the student can see, retagged so its links return to the dashboard. */
  coursework: WithRepoAccess<StudentCourseworkRow>[];
  /** No published assignment exists at all — the class runs on repositories alone. */
  isRepoOnly: boolean;
  /** The student's own and self-formed repositories, for the daybook's repo-only row and the Repos tab. */
  repositories: DashboardRepoRow[];
  feedback: FeedbackItem[];
  recentlyGraded: RecentlyGradedItem[];
  recentlyViewed: RecentlyViewedItem[];
  /** Every self-formed module the student still has to form a team for, newest first. */
  needsTeamRows: SelfFormedNeedsTeam[];
  needsTeam: NeedsTeamItem[];
  resubmits: ResubmitItem[];
  resourceContext: ResourceLinkContext;
}

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    resourceType: 'STUDENT_DASHBOARD',
    attemptedAction: 'view_dashboard',
  });

  // The SERVER's "now" (UTC in production). It is only the card's
  // first-render frame: the browser recomputes in its own zone after
  // hydration, so events are fetched wide enough to cover whichever week
  // that turns out to be.
  const serverNow = dayjs();
  const weekStart = startOfWeek(serverNow);
  const fetchWindow = eventFetchWindow(serverNow);
  const gitOrgLogin = classroom.git_organization?.login ?? null;
  const web = gitWeb(gitContextFor(classroom));

  const dataPromise = (async (): Promise<DashboardData> => {
    // Started alongside the reads below. It never rejects: a failed lookup
    // answers false.
    const quizzesVisiblePromise = loadQuizzesVisible(classroom.id);
    // An account an LMS launch made has no Github or Gitlab login: its
    // repository assignments say only that they need one, and it gets no
    // repository, issue or team link. A failed lookup answers false.
    const launchOnlyPromise = isLaunchOnlyUser(userId).catch(() => false);
    const courseworkContext = { classroomId: classroom.id, userId };
    // Read once for `fetchWindow` here and, only when the coursework dates
    // put a daybook row past it, once more for the remainder below.
    const fetchCalendar = ({ from, to }: ReturnType<typeof eventFetchWindow>) =>
      ClassmojiService.calendar
        .getClassroomCalendar(classroom.id, from.toDate(), to.toDate(), userId)
        .catch(
          (): Awaited<ReturnType<typeof ClassmojiService.calendar.getClassroomCalendar>> => []
        );
    const [weekEventsRaw, selfFormed, regradeRequests, repoAssignmentsRead, assignmentListing] =
      await Promise.all([
        fetchCalendar(fetchWindow),
        // The published self-formed group repositories and the student's team
        // for each, for the team card.
        ClassmojiService.team.findSelfFormedForStudent(classroom.id, userId),
        ClassmojiService.regradeRequest.findMany({
          student_id: userId,
          classroom_id: classroom.id,
        }),
        // Null on failure, so the grade line below is skipped rather than
        // computed without the student's repo grades.
        ClassmojiService.helper.findAllAssignmentsForStudent(userId, classSlug).catch(() => null),
        // The classroom's published assignments, for the coursework rows below.
        ClassmojiService.studentCoursework
          .listPublishedAssignments(classroom.id)
          .catch((error): CourseworkAssignment[] | null => {
            console.error(
              '[student dashboard] assignment listing failed',
              courseworkContext,
              error
            );
            return null;
          }),
      ]);
    const allRepoAssignments = repoAssignmentsRead ?? [];
    const quizzesVisible = await quizzesVisiblePromise;
    const launchOnly = await launchOnlyPromise;

    // Every assignment the student can see, every type, the same rows the
    // Assignments page lists (the submission rows and the listing read above
    // are reused). A failed read is logged and leaves the dashboard empty.
    const courseworkRaw: StudentCourseworkRow[] = assignmentListing
      ? await ClassmojiService.studentCoursework
          .listForStudent({
            classroomId: classroom.id,
            classroomSlug: classSlug,
            userId,
            quizzesVisible,
            gitOrgLogin,
            git: gitContextFor(classroom),
            repoSubmissions: allRepoAssignments,
            assignments: assignmentListing,
            // Also what opens later and what is still being set up, for the
            // daybook's "out" cards and the weekly summary's "opens" clause.
            includeUnopened: true,
          })
          .catch((error): StudentCourseworkRow[] => {
            console.error('[student dashboard] coursework read failed', courseworkContext, error);
            return [];
          })
      : [];

    // Every assignment/quiz row's own links reuse the Assignments tab's
    // `from=assignments` tag (forms: `fromLabel=Assignments&fromUrl=...`),
    // wrong here — retagged so each leads back to the dashboard instead.
    const dashboardUrl = `${process.env.WEBAPP_URL ?? new URL(request.url).origin}/student/${classSlug}/dashboard`;
    const retagForDashboard = <T extends StudentCourseworkRow>(row: T): T => {
      if (row.type === 'FORM') {
        return {
          ...row,
          href: row.href ? retagPagesBackLink(row.href, 'Dashboard', dashboardUrl) : row.href,
          action:
            row.action && row.action.kind === 'FILL_OUT'
              ? {
                  ...row.action,
                  href: retagPagesBackLink(row.action.href, 'Dashboard', dashboardUrl),
                }
              : row.action,
        };
      }
      return {
        ...row,
        href: row.href ? retagNavFrom(row.href, 'dashboard') : row.href,
        action:
          row.action && row.action.kind === 'OPEN'
            ? { ...row.action, href: retagNavFrom(row.action.href, 'dashboard') }
            : row.action,
      };
    };
    const coursework = withRepoAccess(courseworkRaw, launchOnly).map(retagForDashboard);
    // The daybook and weekly summary never read a quiz's raw percentage or a
    // repo's graders/grades (E1 — grades reach the page as emoji, never the
    // number): stripped from what reaches the client, same as the old Up
    // next card's rows did.
    const clientCoursework: WithRepoAccess<StudentCourseworkRow>[] = coursework.map(
      ({ score: _score, repo: _repo, ...row }) => ({
        ...row,
        score: null,
      })
    );
    // A class run on repositories alone has no assignment dates to anchor the
    // daybook's today row to: it gets the repo list instead of "Nothing new".
    const isRepoOnly = assignmentListing !== null && assignmentListing.length === 0;

    // The student's own repositories, plus any self-formed ones they still
    // have to join a team for — the Repos tab (every class) and, for a
    // repo-only class, the daybook's today row.
    const owned = await ClassmojiService.gitRepo
      .findForStudent(classroom.id, userId)
      .catch((error): Awaited<ReturnType<typeof ClassmojiService.gitRepo.findForStudent>> => {
        console.error('[student dashboard] repositories read failed', courseworkContext, error);
        return [];
      });
    // `findSelfFormedForStudent` tells a team apart from "none" only by its
    // SELF_FORMED tag (named after the repository's slug): a team assigned
    // directly rather than through self-formation (e.g. a fixture or a
    // staff-made team) owns a repo here with no such tag, so it reads as
    // "no team" too — the same repository would otherwise show up twice,
    // once from `owned` and again from `selfFormed` asking them to join one.
    const ownedRepositoryIds = new Set(owned.map(repo => repo.repository.id));
    // A learner with no git account has no team to join for a repository.
    const selfFormedNeedingTeam = launchOnly
      ? []
      : selfFormed.filter(
          s => !s.team && s.formationOpen && !ownedRepositoryIds.has(s.repository.id)
        );
    const repositories: DashboardRepoRow[] = [
      ...owned.map(repo => ({
        id: repo.id,
        title: repo.repository.title,
        url: launchOnly ? null : web.repo(repo.name),
        lastPushAt: repo.last_push_at?.toISOString() ?? null,
        joinHref: null,
        createdAt: repo.repository.created_at.toISOString(),
      })),
      ...selfFormedNeedingTeam.map(s => ({
        id: s.repository.id,
        title: s.repository.title,
        url: null,
        lastPushAt: null,
        joinHref: `/student/${classSlug}/repos/${s.repository.slug}/team`,
        createdAt: s.repository.created_at.toISOString(),
      })),
    ]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 5)
      .map(({ createdAt: _createdAt, ...repo }) => repo);

    // The reader's own repository assignments, which turn a linked assignment
    // into a link to THEIR GitHub issue — same shape the full Calendar page
    // builds for the same reason (see student.$class.calendar/route.tsx).
    const repoAssignmentsByAssignmentId: Record<
      string,
      { provider_issue_number: number | null; git_repo: { name: string } }
    > = {};
    allRepoAssignments.forEach(ra => {
      if (!launchOnly && ra.git_repo?.name) {
        repoAssignmentsByAssignmentId[ra.assignment_id] = {
          provider_issue_number: ra.provider_issue_number,
          git_repo: { name: ra.git_repo.name },
        };
      }
    });
    const resourceContext: ResourceLinkContext = {
      classSlug,
      rolePrefix: 'student',
      pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
      slidesUrl: process.env.SLIDES_URL || 'http://localhost:6500',
      gitOrgLogin,
      git: gitContextFor(classroom),
      repoAssignmentsByAssignmentId,
    };

    // `fetchWindow` ends with next week; a deadline further out still gets a
    // daybook row, and that row needs its day's meetings too.
    const laterWindow = laterDaybookWindow(fetchWindow.to, clientCoursework, [], serverNow);
    const laterEventsRaw = laterWindow ? await fetchCalendar(laterWindow) : [];
    const { weekEvents, daybookEvents } = buildWeekAndDaybookEvents(weekEventsRaw, laterEventsRaw);
    // Recent grades: released repo and file upload grades (emoji, as on the
    // Assignments page) and quiz grades (the counting attempt's grade as the
    // classroom's emoji, shown as soon as it completes; never the number, E1),
    // newest first. All come from the coursework rows, so a grade shows here
    // only for an assignment the student can see there.
    const repoFeedback: FeedbackItem[] = coursework.flatMap(row =>
      row.repo && row.repo.gradesReleased && row.repo.grades.length > 0
        ? [
            {
              id: row.repo.gitRepoAssignmentId,
              assignmentTitle: row.title,
              closedAt: row.repo.closedAt,
              graders: row.repo.graders,
              grades: row.repo.grades,
              // The in-app instructions screen, which shows the released
              // grade itself — preferred over the git host. The issue/repo
              // is kept only as a fallback for the rare row with no
              // resolvable in-app page (see resolveRepoAssignmentHref).
              href: row.href,
              issueUrl: row.repo.issueUrl ?? row.repo.repoUrl,
            },
          ]
        : []
    );
    const quizFeedback: FeedbackItem[] = coursework
      .filter(row => row.type === 'QUIZ' && row.score !== null)
      .map(row => ({
        id: `quiz-${row.assignmentId}`,
        kind: 'QUIZ' as const,
        assignmentTitle: row.title,
        closedAt: row.scoredAt,
        graders: [],
        grades: [],
        issueUrl: null,
        scoreEmoji: row.scoreEmoji ?? null,
        originalScoreEmoji: row.originalScoreEmoji ?? null,
        adjusted: row.adjusted ?? false,
        countedScoreEmoji: row.countedScoreEmoji ?? null,
        lateHours: row.numLateHours,
        href: row.href,
      }));
    // A file upload's row carries its grade only once grades are released.
    const gradedUploads = coursework.filter(row => row.type === 'SUBMISSION' && row.scoreEmoji);
    const uploadFeedback: FeedbackItem[] = gradedUploads.map(row => ({
      id: `handin-${row.assignmentId}`,
      kind: 'SUBMISSION' as const,
      assignmentTitle: row.title,
      closedAt: row.scoredAt,
      graders: [],
      grades: [],
      issueUrl: null,
      scoreEmoji: row.scoreEmoji ?? null,
      href: row.href,
    }));
    const feedback: FeedbackItem[] = [...repoFeedback, ...quizFeedback, ...uploadFeedback]
      .sort((a, b) => {
        const at = a.closedAt ? new Date(a.closedAt).getTime() : 0;
        const bt = b.closedAt ? new Date(b.closedAt).getTime() : 0;
        return bt - at;
      })
      .slice(0, 8);

    // Same recency rule as `feedback` above, kept as its own shape since the
    // weekly summary's "View grades for X" chip needs the assignment's own id
    // and in-app href, which FeedbackItem doesn't carry for a repo grade.
    const recentlyGraded: RecentlyGradedItem[] = coursework
      .flatMap(row => {
        if (row.repo && row.repo.gradesReleased && row.repo.grades.length > 0) {
          return [
            {
              assignmentId: row.assignmentId,
              title: row.title,
              gradedAt: row.repo.closedAt,
              href: row.href,
            },
          ];
        }
        if ((row.type === 'QUIZ' && row.score !== null) || gradedUploads.includes(row)) {
          return [
            {
              assignmentId: row.assignmentId,
              title: row.title,
              gradedAt: row.scoredAt,
              href: row.href,
            },
          ];
        }
        return [];
      })
      .sort((a, b) => {
        const at = a.gradedAt ? new Date(a.gradedAt).getTime() : 0;
        const bt = b.gradedAt ? new Date(b.gradedAt).getTime() : 0;
        return bt - at;
      });

    const needsTeamRows: SelfFormedNeedsTeam[] = selfFormedNeedingTeam
      .map(s => ({ moduleTitle: s.repository.title, moduleSlug: s.repository.slug }))
      .reverse();
    // Same rows, for the weekly summary's "Choose a team" clause — pre-built
    // with the card's own href logic, since the summary is a pure function
    // with no `classSlug` of its own.
    const needsTeam: NeedsTeamItem[] = needsTeamRows.map(s => ({
      moduleTitle: s.moduleTitle,
      href: teamHref(classSlug, s.moduleSlug),
    }));

    // A request is on a repo submission or on a quiz attempt; a quiz one is
    // labelled as a quiz with its attempt number. Where the classroom does
    // not show quizzes, its quiz requests are left out (the predicate the
    // rest of this page and `regradeRequest.findManyForDisplay` use).
    const showQuizRequests = await quizzesVisiblePromise;
    const resubmits: ResubmitItem[] = regradeRequests
      .filter(r => showQuizRequests || !r.quiz_attempt_id)
      .map(r => {
        const attempt = r.quiz_attempt;
        if (attempt) {
          return {
            id: r.id,
            kind: 'QUIZ' as const,
            // The quiz's own name, as the requests page shows it.
            assignmentTitle: attempt.quiz.name || 'Quiz',
            attemptNumber: attempt.attempt_number,
            status: r.status,
            createdAt: r.created_at,
          };
        }
        return {
          id: r.id,
          kind: 'REPO' as const,
          assignmentTitle: r.git_repo_assignment?.assignment?.title ?? 'Assignment',
          attemptNumber: null,
          status: r.status,
          createdAt: r.created_at,
        };
      });

    // This viewer's own browsing history — not other people's data outside
    // View as, so no audit row there (Ship Runbook: "A user reading their
    // own state on a normal page load is not logged"). Under View as it
    // genuinely is someone else's browsing history, and is audited below,
    // same as the page reader's own ticks/unlocks are.
    //
    // Independent of recent_viewers_enabled (the "who else is viewing this"
    // presence feature, read by the /student layout loader): this dashboard
    // card has its own flag, so turning one off never silences the other.
    const { recentlyViewed: recentlyViewedEnabled } =
      ClassmojiService.resourceView.resourceViewFlags(classroom.settings);
    const recentlyViewed = recentlyViewedEnabled
      ? await ClassmojiService.resourceView.getRecentlyViewedByUser({
          userId,
          classroomId: classroom.id,
          rolePrefix: 'student',
          classSlug,
          pagesUrl: resourceContext.pagesUrl!,
          slidesUrl: resourceContext.slidesUrl!,
          // A student never sees draft/unpublished content, including something
          // they genuinely opened before it was taken back to draft.
          includeDrafts: false,
        })
      : [];
    if (await requestImpersonator(request)) {
      await recordView(
        request,
        { userId, classroom, membership },
        {
          resourceType: 'DASHBOARD',
          tool: 'web:dashboard.recently_viewed',
          data: { count: recentlyViewed.length },
        }
      );
    }

    return {
      serverToday: serverNow.format('YYYY-MM-DD'),
      weekStart: weekStart.format('YYYY-MM-DD'),
      weekEvents,
      daybookEvents,
      coursework: clientCoursework,
      isRepoOnly,
      repositories,
      feedback,
      recentlyGraded,
      recentlyViewed,
      needsTeamRows,
      needsTeam,
      resubmits,
      resourceContext,
    };
  })();

  // The classroom's name is already in hand (from the gate above) and
  // doesn't need the async payload below — returned alongside it so the
  // page title ("This Week in X") renders on the first frame instead of
  // waiting on the Suspense boundary.
  return { classroomName: classroom.name, data: dataPromise };
};

const StudentDashboard = ({ loaderData }: Route.ComponentProps) => {
  const { classroomName, data } = loaderData;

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
                  generateWeekSummary(
                    d.coursework,
                    d.recentlyGraded,
                    d.weekEvents,
                    d.needsTeam,
                    now
                  )
                }
              />
              <DaybookSpine
                coursework={d.coursework}
                events={d.daybookEvents}
                repositories={d.repositories}
                isRepoOnly={d.isRepoOnly}
                serverToday={d.serverToday}
                resourceContext={d.resourceContext}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 lg:gap-7 mt-3">
                <RecentlyViewedCard items={d.recentlyViewed} />
                <FeedbackResubmitCard feedback={d.feedback} resubmits={d.resubmits} />
              </div>
            </div>
          )}
        </Await>
      </Suspense>
    </div>
  );
};

export default StudentDashboard;
