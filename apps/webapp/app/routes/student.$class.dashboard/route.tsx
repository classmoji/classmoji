import { Suspense } from 'react';
import { gitContextFor, gitWeb } from '~/utils/gitWeb';
import { Await, useParams } from 'react-router';
import { Skeleton } from 'antd';
import dayjs from 'dayjs';
import {
  ClassmojiService,
  type CourseworkAssignment,
  type LinkedMaterial,
  type StudentCourseworkRow,
} from '@classmoji/services';
import type { StudentGradeSummary } from '@classmoji/utils';
import type { Route } from './+types/route';
import { assertClassroomAccess } from '~/utils/helpers';
import { loadQuizzesVisible } from '~/utils/classroomProFlag.server';
import { courseworkMaterials } from '~/utils/courseworkMaterials.server';
import PageTitle from '~/components/ui/display/PageTitle';
import { retagNavFrom } from '~/utils/navFrom';
import { retagPagesBackLink } from '~/utils/pagesBackLink';
import WeeklyCalendarCard, { type WeekEvent } from './WeeklyCalendarCard';
import UpNextCard, { type ComingUpRow, type DashboardRepoRow, type UpNextRow } from './UpNextCard';
import { eventFetchWindow, startOfWeek } from './week';
import { learnerNamerFor } from '@classmoji/services/learner-name';
import { isLaunchOnlyUser } from '@classmoji/services/launch-only';
import { withRepoAccess } from '~/utils/repoAccess';
import RetroTabsCard, {
  type FeedbackItem,
  type ResubmitItem,
  type TeamSummary,
  type SelfFormedNeedsTeam,
} from './RetroTabsCard';

interface DashboardData {
  weekStart: string;
  weekEvents: WeekEvent[];
  /**
   * What the student still owes, soonest due first: every type, at most five,
   * each with the published pages and decks linked to its assignment.
   */
  upNext: UpNextRow[];
  /** Published work that has not opened, or is still being set up; at most three. */
  comingUp: ComingUpRow[];
  /** Staff previewing the dashboard start a quiz from the quiz list instead. */
  viewerIsStudent: boolean;
  /** Whether the class has any published assignment; the Assignments link hides otherwise. */
  hasAssignments: boolean;
  /**
   * For a class with no published assignment, the student's repositories in
   * the Up next card instead, newest first; null when the class has some.
   */
  repositories: DashboardRepoRow[] | null;
  feedback: FeedbackItem[];
  team: TeamSummary | null;
  needsTeam: SelfFormedNeedsTeam | null;
  resubmits: ResubmitItem[];
  /** The student's final or estimated grade; null when the classroom shows neither. */
  gradeSummary: StudentGradeSummary | null;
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

  // Sunday-start week in the SERVER's time zone (UTC in production). It is only
  // the card's first-render frame: the browser recomputes the week in its own
  // zone after hydration, so events are fetched wide enough to cover whichever
  // week that turns out to be.
  const serverNow = dayjs();
  const weekStart = startOfWeek(serverNow);
  const fetchWindow = eventFetchWindow(serverNow);
  const gitOrgLogin = classroom.git_organization?.login ?? null;
  const web = gitWeb(gitContextFor(classroom));
  // Students only, and only where the owner released final grades or turned
  // the estimate on: staff previewing the dashboard get none, and nothing is
  // read for it otherwise.
  const showGradeSummary = ClassmojiService.helper.showsGradeSummary(
    membership?.role,
    classroom.settings
  );

  const dataPromise = (async (): Promise<DashboardData> => {
    // Started alongside the reads below. It never rejects: a failed lookup
    // answers false.
    const quizzesVisiblePromise = loadQuizzesVisible(classroom.id);
    // An account an LMS launch made has no Github or Gitlab login: its
    // repository assignments say only that they need one, and it gets no
    // repository, issue or team link. A failed lookup answers false.
    const launchOnlyPromise = isLaunchOnlyUser(userId).catch(() => false);
    const courseworkContext = { classroomId: classroom.id, userId };
    const [weekEventsRaw, selfFormed, regradeRequests, repoAssignmentsRead, assignmentListing] =
      await Promise.all([
        ClassmojiService.calendar
          .getClassroomCalendar(
            classroom.id,
            fetchWindow.from.toDate(),
            fetchWindow.to.toDate(),
            userId
          )
          .catch(() => [] as unknown[]),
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

    // The grade line: the released final grade, else the estimate over
    // released work (the shared entry point MCP my_grades calls too). Only the
    // result is sent; the letter override never is before release.
    const gradeSummaryPromise: Promise<StudentGradeSummary | null> =
      showGradeSummary && repoAssignmentsRead
        ? ClassmojiService.helper
            .gradeSummaryForStudent({
              role: membership?.role,
              classroomId: classroom.id,
              userId,
              submissions: repoAssignmentsRead,
              letterOverride: membership?.letter_grade,
              settings: classroom.settings,
            })
            .catch((error): null => {
              console.error('[student dashboard] grade summary failed', courseworkContext, error);
              return null;
            })
        : Promise.resolve(null);

    // Every assignment the student can see, every type, the same rows the
    // Assignments page lists (the submission rows and the listing read above
    // are reused). A failed read is logged and leaves Up next empty.
    const courseworkRead: StudentCourseworkRow[] = assignmentListing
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
            // card's "Coming up" lines (never Up next: nothing to do yet).
            includeUnopened: true,
          })
          .catch((error): StudentCourseworkRow[] => {
            console.error('[student dashboard] coursework read failed', courseworkContext, error);
            return [];
          })
      : [];
    const coursework = withRepoAccess(courseworkRead, launchOnly);

    // A class run on repositories alone has nothing for Up next: list the
    // student's repositories there, newest first, with the self-formed ones
    // they still have to join a team for.
    let repositories: DashboardRepoRow[] | null = null;
    if (assignmentListing && assignmentListing.length === 0) {
      const owned = await ClassmojiService.gitRepo
        .findForStudent(classroom.id, userId)
        .catch((error): Awaited<ReturnType<typeof ClassmojiService.gitRepo.findForStudent>> => {
          console.error('[student dashboard] repositories read failed', courseworkContext, error);
          return [];
        });
      repositories = [
        ...owned.map(repo => ({
          id: repo.id,
          title: repo.repository.title,
          name: repo.name,
          url: web.repo(repo.name),
          lastPushAt: repo.last_push_at?.toISOString() ?? null,
          joinHref: null,
          createdAt: repo.repository.created_at.toISOString(),
        })),
        // A learner with no git account has no team to join for a repository.
        ...selfFormed
          .filter(s => !launchOnly && !s.team && s.formationOpen)
          .map(s => ({
            id: s.repository.id,
            title: s.repository.title,
            name: null,
            url: null,
            lastPushAt: null,
            joinHref: `/student/${classSlug}/repos/${s.repository.slug}/team`,
            createdAt: s.repository.created_at.toISOString(),
          })),
      ]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 5);
    }

    // Up next/Recent grades reuse the Assignments tab's own rows, already
    // tagged `from=assignments` (forms: `fromLabel=Assignments&fromUrl=...`)
    // by the shared service. Shown on the dashboard instead, that tag is
    // wrong — retargeted here so each leads back to the dashboard.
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

    // Picked before the repository links come off, so a repository assignment
    // still owed by a learner with no git account stays in Up next, saying
    // only that it needs one.
    const upNextRows = withRepoAccess(
      ClassmojiService.studentCoursework.upNext(courseworkRead),
      launchOnly
    ).map(retagForDashboard);
    // The pages and decks linked to each Up next assignment, so a row leads to
    // what the work is about as well as to where it is done. Published ones
    // only, whoever is looking. A failed read is logged and leaves the rows
    // without them. None for a row that needs a git account: it says only that.
    const materialRows = upNextRows.filter(row => !row.needsGitAccount);
    const materials = materialRows.length
      ? await ClassmojiService.studentCoursework
          .linkedMaterials(
            classroom.id,
            materialRows.map(row => row.assignmentId)
          )
          .catch((error): Map<string, LinkedMaterial[]> => {
            console.error('[student dashboard] linked materials failed', courseworkContext, error);
            return new Map();
          })
      : new Map<string, LinkedMaterial[]>();
    // The card shows no repo details, so none are sent. Every row keeps the
    // hours its student bought (repo or quiz), so a row inside them is not
    // overdue.
    // Nor a quiz row's raw percentage (`score`): grades reach the page as emoji (E1).
    const upNext: UpNextRow[] = upNextRows.map(({ repo: _repo, score: _score, ...row }) => ({
      ...row,
      materials: row.needsGitAccount
        ? []
        : courseworkMaterials(materials.get(row.assignmentId), classSlug),
    }));

    // What the student cannot open yet, as the Assignments page lists it:
    // being set up first (it is already released), then by opening time.
    const comingUp: ComingUpRow[] = coursework
      .filter(row => row.status === 'PREPARING' || row.status === 'SCHEDULED')
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === 'PREPARING' ? -1 : 1;
        return (a.opensAt ?? '').localeCompare(b.opensAt ?? '') || a.title.localeCompare(b.title);
      })
      .slice(0, 3)
      .map(row => ({
        assignmentId: row.assignmentId,
        type: row.type,
        title: row.title,
        moduleTitle: row.module.title,
        opensAt: row.opensAt ?? null,
        teamHref: row.teamHref ?? null,
        needsGitAccount: row.needsGitAccount === true,
      }));

    const weekEvents: WeekEvent[] = (weekEventsRaw as Array<Record<string, unknown>>).map(e => ({
      id: String(e.id),
      title: String(e.title),
      start_time: e.start_time as string | Date,
      event_type: (e.event_type as string | null) ?? null,
      is_deadline: Boolean(e.is_deadline),
    }));

    // Recent grades: released repo grades (emoji, as on the Assignments page)
    // and quiz grades (the counting attempt's grade as the classroom's emoji,
    // shown as soon as it completes; never the number, E1), newest first. Both come from the coursework rows, so a grade
    // shows here only for an assignment the student can see there.
    const repoFeedback: FeedbackItem[] = coursework.flatMap(row =>
      row.repo && row.repo.gradesReleased && row.repo.grades.length > 0
        ? [
            {
              id: row.repo.gitRepoAssignmentId,
              assignmentTitle: row.title,
              closedAt: row.repo.closedAt,
              graders: row.repo.graders,
              grades: row.repo.grades,
              // The issue in ISSUE mode, the repo itself in REPO mode.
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
        href: row.href ? retagNavFrom(row.href, 'dashboard') : row.href,
      }));
    const feedback: FeedbackItem[] = [...repoFeedback, ...quizFeedback]
      .sort((a, b) => {
        const at = a.closedAt ? new Date(a.closedAt).getTime() : 0;
        const bt = b.closedAt ? new Date(b.closedAt).getTime() : 0;
        return bt - at;
      })
      .slice(0, 8);

    // Team card: the newest self-formed repository the student still has to
    // form a team for wins, since that is the one thing they must act on;
    // otherwise their newest team. Every published self-formed repository
    // counts, with or without a module or assignment.
    const withTeam = selfFormed.filter(s => s.team);
    const latestTeam = withTeam[withTeam.length - 1];
    // Teammates' names as this viewer gets them (the classroom's learner-name
    // mode for a learner; staff see full names).
    const namer = latestTeam?.team
      ? await learnerNamerFor({ classroomId: classroom.id, viewerId: userId })
      : null;
    const team: TeamSummary | null =
      latestTeam?.team && namer
        ? {
            moduleTitle: latestTeam.repository.title,
            moduleSlug: latestTeam.repository.slug,
            teamName: latestTeam.team.name,
            members: latestTeam.team.memberships.map(mb => ({
              id: mb.user.id,
              name: namer.name(mb.user),
              // The viewer's own team: teammates see each other's logins.
              login: namer.login(mb.user.id, mb.user.login, { teammate: true }),
              image: mb.user.image ?? null,
            })),
            repoUrl:
              !launchOnly && gitOrgLogin && latestTeam.gitRepoName
                ? web.repo(latestTeam.gitRepoName)
                : null,
          }
        : null;
    const missing = launchOnly ? [] : selfFormed.filter(s => !s.team && s.formationOpen);
    const latestMissing = missing[missing.length - 1];
    const needsTeam: SelfFormedNeedsTeam | null = latestMissing
      ? { moduleTitle: latestMissing.repository.title, moduleSlug: latestMissing.repository.slug }
      : null;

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

    return {
      // A plain date, which dayjs parses as local midnight on either side.
      weekStart: weekStart.format('YYYY-MM-DD'),
      weekEvents,
      upNext,
      comingUp,
      viewerIsStudent: membership?.role === 'STUDENT',
      feedback,
      team,
      needsTeam,
      // A failed listing keeps the link rather than hide it on a guess.
      hasAssignments: assignmentListing === null || assignmentListing.length > 0,
      repositories,
      resubmits,
      gradeSummary: await gradeSummaryPromise,
    };
  })();

  return { data: dataPromise };
};

const StudentDashboard = ({ loaderData }: Route.ComponentProps) => {
  const { class: classSlug } = useParams();
  const slug = classSlug ?? '';
  const { data } = loaderData;

  return (
    <div className="min-h-full">
      <PageTitle className="mt-2 mb-4">Dashboard</PageTitle>

      <Suspense fallback={<Skeleton active paragraph={{ rows: 8 }} />}>
        <Await resolve={data} errorElement={null}>
          {(d: DashboardData) => (
            <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] gap-6 lg:gap-7 lg:grid-rows-[auto_1fr] lg:min-h-[calc(100vh-10rem)]">
              <div className="lg:col-span-2">
                <WeeklyCalendarCard
                  events={d.weekEvents}
                  weekStart={d.weekStart}
                  classSlug={slug}
                />
              </div>
              <UpNextCard
                rows={d.upNext}
                comingUp={d.comingUp}
                classSlug={slug}
                viewerIsStudent={d.viewerIsStudent}
                hasAssignments={d.hasAssignments}
                repositories={d.repositories}
              />
              <RetroTabsCard
                feedback={d.feedback}
                team={d.team}
                needsTeam={d.needsTeam}
                resubmits={d.resubmits}
                gradeSummary={d.gradeSummary}
                classSlug={slug}
              />
            </div>
          )}
        </Await>
      </Suspense>
    </div>
  );
};

export default StudentDashboard;
