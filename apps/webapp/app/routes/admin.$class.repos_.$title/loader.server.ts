// The repository page's data, loaded once and served to two routes.
//
// It lives outside the route module because React Router only strips
// `loader`, `action`, `middleware` and `headers` from a route's client bundle.
// A loader FACTORY exported from the route file is none of those, so its
// `~/utils/routeAuth.server` import would follow the component into the
// browser. Here, behind `.server`, both routes import a ready-made loader and
// the whole module drops out of the client build with their `loader` export.
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomAdmin, requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { loadQuizzesVisible } from '~/utils/classroomProFlag.server';
import type { LinkedPage } from './LinkedPages';
import { gitTerms } from '~/utils/gitWeb';
import { classroomForClient } from '~/utils/classroomForClient';
import { withContributions } from '~/utils/repoContributions.server';
import { recordView } from '~/utils/viewAudit.server';
import { canMutate } from '~/utils/mutationRefusal.server';
import { staffFeedbackView } from '~/utils/submissionFeedback';

type LoaderArgs = { params: Record<string, string | undefined>; request: Request };

/**
 * The repository page's loader, with the access gate left open.
 *
 * Everything it does is a read, so the assistant route serves the same page
 * from the same query with `requireClassroomTeachingTeam` instead — see
 * `assistant.$class_.repos_.$title`. The gate is the only difference; keeping
 * one loader is what stops the two pages drifting apart. Writes are NOT shared:
 * the action below stays behind requireClassroomAdmin.
 */
export const buildLoader =
  (gate: typeof requireClassroomAdmin | typeof requireClassroomTeachingTeam) =>
  async ({ params, request }: LoaderArgs) => {
    const { class: classSlug, title } = params;

    const { classroom, userId, membership, impersonatedBy } = await gate(request, classSlug!, {
      resourceType: 'REPOSITORIES',
      action: 'view_module',
    });

    const repository = await ClassmojiService.repository.findBySlugAndTitle(classSlug!, title!, {
      includePages: true,
    });
    const repos = await ClassmojiService.gitRepo.findByRepository(classSlug!, repository!.id);

    // Attach each repo's latest autograding result + the configured test count.
    const latestAutograding = await ClassmojiService.autogradingResult.findLatestByGitRepoIds(
      repos.map(r => r.id)
    );
    const { repos: reposWithContributions, contributors } = await withContributions({
      request,
      classroom,
      userId,
      role: membership?.role,
      repository: repository!,
      repos,
    });
    const reposWithAutograding = reposWithContributions.map(r => ({
      ...r,
      autograding_result: latestAutograding.get(r.id) ?? null,
    }));

    // Every submission's latest regrade request (open or resolved), so the
    // Grade cell's "add a grade" icon can gate itself shut while one is
    // IN_REVIEW, matching the assignment page and the grading queue.
    const regrades = await ClassmojiService.regradeRequest.findLatestByGitRepoAssignmentIds(
      reposWithAutograding.flatMap(r => (r.assignments ?? []).map((a: { id: string }) => a.id))
    );
    const reposWithRegrades = reposWithAutograding.map(r => ({
      ...r,
      assignments: (r.assignments ?? []).map((a: { id: string; [key: string]: unknown }) => ({
        ...a,
        regrade: regrades.get(a.id) ?? null,
      })),
    }));
    const autogradingTestCount = (
      await ClassmojiService.autogradingTest.findByRepositoryId(repository!.id)
    ).length;
    // Who can be picked as a grader: the pool the RANDOM bulk assignment draws
    // from (ASSISTANT and TEACHER marked as graders), plus the owners, who grade
    // by hand but are never drawn automatically (#1060). Listing fewer would
    // offer a narrower set of options than the graders actually assigned here.
    // What the grader picker reads of each grader: id, login and name.
    const assistants = (
      await ClassmojiService.gitRepoAssignmentGrader.findAssignableGraders(classroom.id)
    ).map(({ id, login, name }) => ({ id, login, name }));

    const emojiMappings = await ClassmojiService.emojiMapping.findByClassroomId(classroom.id);

    // The assignments that submit through this repository (with their module),
    // plus what the assignment modal needs to edit one, and the roster size so
    // the header can say how many students have a copy.
    const [allAssignments, modules, repositories, candidates, students, quizzesVisible, classroomSettings] =
      await Promise.all([
        ClassmojiService.assignment.listForClassroom(classroom.id),
        ClassmojiService.module.findByClassroomSlug(classSlug!),
        ClassmojiService.repository.findByClassroomId(classroom.id),
        ClassmojiService.module.getCandidateContent(classroom.id),
        ClassmojiService.classroomMembership.findUsersByRoles(classroom.id, ['STUDENT']),
        loadQuizzesVisible(classroom.id),
        // Only this one number reaches the client — getClassroomSettingsForServer's
        // own result (secrets included) never does.
        ClassmojiService.classroom.getClassroomSettingsForServer(classroom.id),
      ]);
    const assignments = allAssignments.filter(a => a.repository_id === repository!.id);
    const latePenaltyPointsPerHour = Number(classroomSettings?.late_penalty_points_per_hour ?? 0);
    // Feedback is written where the classroom takes changes, never while
    // viewing as someone (it is shown under its author's name) — same rule
    // as the assignment page.
    const canWriteFeedback = canMutate(classroom, membership?.role) && !impersonatedBy;

    // The in-app feedback texts, one request across every assignment this
    // repo has (`findManyForStaff` itself only returns a text where that
    // submission's own assignment has feedback going IN_APP, so there's no
    // need to pre-filter which assignments to ask about).
    const assignmentById = new Map(assignments.map(a => [a.id, a]));
    const allRaIds = reposWithAutograding.flatMap(r => (r.assignments ?? []).map(a => a.id));
    const feedbackReads = await ClassmojiService.submissionFeedback.findManyForStaff({
      classroomId: classroom.id,
      gitRepoAssignmentIds: allRaIds,
      viewerId: userId,
    });
    const reposWithFeedback = reposWithRegrades.map(r => ({
      ...r,
      assignments: (r.assignments ?? []).map(a => ({
        ...a,
        staff_feedback: staffFeedbackView(
          assignmentById.get(a.assignment_id)?.feedback_place,
          feedbackReads.get(a.id)
        ),
      })),
    }));

    // Linked pages = pages linked to the repository unit + to any of its assignments.
    // PageLink rows carry `.page` (the Page) when includePages is set on the query.
    const linkedPages: LinkedPage[] = [];
    type PageLinkLike = {
      id: string;
      page?: { id: string; title: string; is_draft: boolean; updated_at: Date } | null;
    };
    for (const link of (repository?.pages ?? []) as PageLinkLike[]) {
      if (link.page) {
        linkedPages.push({
          id: link.id,
          pageId: link.page.id,
          title: link.page.title,
          linkedTo: `linked to ${gitTerms(classroom.git_organization?.provider === 'GITLAB').repo}`,
          isDraft: link.page.is_draft,
          updatedAt: link.page.updated_at,
        });
      }
    }
    for (const a of (repository?.assignments ?? []) as Array<{
      title: string;
      pages?: PageLinkLike[];
    }>) {
      for (const link of a.pages ?? []) {
        if (link.page) {
          linkedPages.push({
            id: link.id,
            pageId: link.page.id,
            title: link.page.title,
            linkedTo: `linked to ${a.title}`,
            isDraft: link.page.is_draft,
            updatedAt: link.page.updated_at,
          });
        }
      }
    }

    // Every student's submissions through this repository (the MCP's
    // list_submissions row filtered by repository_id).
    await recordView(
      request,
      { userId, classroom, membership },
      {
        resourceType: 'GIT_REPO_ASSIGNMENT',
        tool: 'web:repository.submissions',
        data: { repository_id: repository!.id, count: repos.length },
      }
    );

    return {
      repository,
      repos: reposWithFeedback,
      contributors,
      assignments,
      assistants,
      emojiMappings,
      latePenaltyPointsPerHour,
      canWriteFeedback,
      classroom: classroomForClient(classroom),
      linkedPages,
      autogradingTestCount,
      studentCount: students.length,
      modules: modules.map(m => ({ id: m.id, title: m.title })),
      repositories: repositories.map(r => ({
        id: r.id,
        title: r.title,
        slug: r.slug,
        type: r.type,
        is_published: r.is_published,
      })),
      // Where the classroom's quizzes are hidden no quiz leaves the loader.
      // (The modal binds no quiz: a quiz's assignment is made in the quiz
      // form.)
      candidates: quizzesVisible ? candidates : { ...candidates, quizzes: [] },
      boundFormIds: allAssignments.map(a => a.form_id).filter(Boolean) as string[],
    };
  };

/** OWNER only — the /admin repository page. */
export const adminLoader = buildLoader(requireClassroomAdmin);

/** OWNER, TEACHER or ASSISTANT — the same page under /assistant, read-only. */
export const teachingTeamLoader = buildLoader(requireClassroomTeachingTeam);
