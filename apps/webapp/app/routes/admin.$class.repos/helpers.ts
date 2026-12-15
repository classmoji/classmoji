import invariant from 'tiny-invariant';
import { auth } from '@trigger.dev/sdk';
import { nanoid } from 'nanoid';

import { ClassmojiService } from '@classmoji/services';
import { needsTeamTag, releasedToRepos, studentReposDue } from '@classmoji/utils';
import Tasks from '@classmoji/tasks';
import { openAssignmentInExistingRepos } from '@classmoji/tasks/assignment-release';
import { syncRepository } from '@classmoji/tasks/repo-sync';
import { gitTerms } from '~/utils/gitWeb';
import { quizzesVisibleOrThrow } from '~/utils/classroomProFlag.server';

/**
 * `classroomId` is the classroom the CALLER was authorized for. The classroom is
 * resolved from it rather than from the slug, and the repository — addressed by
 * a body-supplied id — is checked against it before anything is published.
 */
const skippedNote = (count: number) =>
  `${count} student${count === 1 ? '' : 's'} skipped: no Gitlab account connected yet. ` +
  'Their repositories are created when they connect Gitlab and open Classmoji.';

/**
 * A repository published without an assignment reaches students only through
 * their Repositories page, so the publish says so and points at the fix.
 */
const unassignedNote = (repos: string) =>
  `No assignment uses this yet, so students only see it under ${repos}. ` +
  'Add it to an assignment in a module to give it a deadline and a grade.';

/**
 * The answer to a publish or Sync that `needsTeamTag` refuses (@classmoji/utils:
 * an instructor-assigned team repository with no tag and no team repositories
 * yet), in the assignment form's words.
 */
export const teamTagRefusal = (repo: string) => ({
  error: `Pick the team tag whose teams each get a ${repo}.`,
});

/** Join a publish's notes into the one `info` line the callout shows. */
const withNotes = <T extends object>(
  result: T,
  ...notes: (string | null)[]
): T & { info?: string } => {
  const info = [(result as { info?: string }).info, ...notes].filter(Boolean).join(' ');
  return info ? { ...result, info } : result;
};

/**
 * What a repository publish did besides its answer: `changed` is set when one
 * of its writes changed a stored value (the repository's published flag, or
 * a self-formed repository's released assignments). The action records a
 * publish only when it changed something or queued provisioning.
 */
export interface PublishOutcome {
  changed: boolean;
}

export const publishAssignment = async (
  classroomSlug: string,
  classroomId: string,
  repositoryId: string,
  _userId: string | null = null,
  outcome: PublishOutcome = { changed: false }
) => {
  // Every publish of the flag goes through here, so `outcome` says whether
  // this call flipped it (read under the row's lock by the service).
  const publish = async () => {
    const { changed } = await ClassmojiService.repository.setPublished(
      repositoryId,
      true,
      classroomId
    );
    if (changed) outcome.changed = true;
  };
  try {
    const sessionId = nanoid();
    const classroom = await ClassmojiService.classroom.findById(classroomId);
    const repository = await ClassmojiService.repository.findById(repositoryId);
    const terms = gitTerms(classroom?.git_organization?.provider === 'GITLAB');

    invariant(repository != null, 'Repository not found');
    invariant(repository.classroom_id === classroomId, 'Repository not found in classroom');
    const unassigned = repository.assignments.length === 0 ? unassignedNote(terms.Repos) : null;

    // If repos already exist (re-publish after unpublish), just flip the flag
    const existingRepos = await ClassmojiService.gitRepo.findByRepository(
      classroomSlug,
      repositoryId
    );
    if (existingRepos.length > 0) {
      await publish();
      return withNotes(
        { success: `${terms.Repo} re-published. Use Sync to update ${terms.repos}.` },
        unassigned
      );
    }

    // Provisioning clones the template once per student in background runs the
    // instructor never sees, so a missing or unreachable template is refused
    // here, while the instructor is still looking.
    const templateCheck = await ClassmojiService.repository.checkTemplate(
      repository.template,
      classroomId
    );
    if (!templateCheck.ok) return { error: templateCheck.error };

    // Student repos are made when the repository's first assignment is
    // released (`studentReposDue`; `create_git_repos` holds the same rule).
    // While every assignment on it is scheduled or a draft, publishing only
    // announces it: there is no repo creation to show progress for, so say
    // when the repos will come instead.
    const settings = (classroom as { settings?: { timezone?: string | null } | null } | null)
      ?.settings;
    const courseTimeZone = settings?.timezone || null;
    const publishedAheadOfRelease = async () => {
      if (studentReposDue(repository.assignments, new Date())) return null;
      await publish();
      const nextRelease = repository.assignments
        .map(assignment => assignment.release_at)
        .filter((date): date is Date => date != null && date.getTime() > Date.now())
        .sort((a, b) => a.getTime() - b.getTime())[0];
      return withNotes({
        success: `${terms.Repo} published! Student ${terms.repos} are created when its first assignment opens.`,
        info: nextRelease
          ? `The first one is scheduled to open ${nextRelease.toLocaleString('en-US', {
              weekday: 'short',
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
              timeZoneName: 'short',
              // The course's own time zone where it has set one; the server's
              // (named in the text) otherwise.
              ...(courseTimeZone ? { timeZone: courseTimeZone } : {}),
            })}. Until then students see it as scheduled.`
          : 'Publish an assignment on it to open it to students.',
      });
    };

    let skippedNoGitLab = 0;
    let numReposToCreate = 0;
    let numIssuesToCreate = 0;
    let _numStudents = 0;

    if (repository?.type == 'INDIVIDUAL') {
      // Students who can own a repo here: a git account on the classroom's
      // provider (on a self-managed Gitlab, on its server), read in the query,
      // so a class of thousands of LMS learners costs one read, not a roster.
      const studentList = (
        await ClassmojiService.classroomMembership.findStudentsWithGitLogin(classroom!.id)
      ).map(student => student.login);

      // GitLab: a project is named after, and shared with, the student's GitLab
      // username, so students without GitLab connected can't get one yet. Say
      // so instead of letting the task skip them silently. (A learner with no
      // git account at all is not counted: there is nothing for them to
      // connect.)
      if (classroom?.git_organization?.provider === 'GITLAB') {
        skippedNoGitLab = await ClassmojiService.classroomMembership.countStudentsWithoutGitLogin(
          classroom.id
        );
      }

      // Nobody to provision for yet — an empty roster (pre-term staging) or
      // students none of whom has a git account on the classroom's provider
      // (learners an LMS launch enrolled), so no login to create a repo under.
      // Publish is "make available to students", so it must still
      // succeed: students who join later are provisioned on join, and Sync
      // backfills anyone the join path missed. Returning early also avoids
      // handing the UI a progress session with nothing to report.
      if (studentList.length === 0) {
        await publish();

        return withNotes(
          {
            success: `${terms.Repo} published! Student ${terms.repos} are created as students join.`,
          },
          skippedNoGitLab > 0 ? skippedNote(skippedNoGitLab) : null,
          unassigned
        );
      }

      const waiting = await publishedAheadOfRelease();
      if (waiting) return waiting;

      numReposToCreate = studentList.length;
      numIssuesToCreate =
        repository.assignments.filter(assignment => releasedToRepos(assignment, new Date()))
          .length * studentList.length;
      _numStudents = studentList.length;

      Tasks.createRepositoriesTask.trigger(
        {
          logins: studentList,
          assignmentTitle: repository.title,
          org: classroomSlug,
          sessionId,
        },
        { concurrencyKey: classroomSlug }
      );

      // Publish = "make available to students" — flip visibility immediately so
      // the repository shows up for students as soon as the instructor clicks
      // Publish. Per-student GitHub repos provision in the background above; if
      // that job is slow or partially fails, the repository is still visible
      // (instructors can re-run Sync to fill in missing repos). Mirrors the
      // SELF_FORMED branch below, which already publishes up front.
      await publish();
    } else if (repository.team_formation_mode === 'SELF_FORMED') {
      // For self-formed teams, just mark repository as published
      // Teams and repos will be created when students form their teams
      await publish();
      // Nothing provisions per-team repos until a team forms, so the
      // assignments whose release date has passed would otherwise stay
      // drafts. Publish them now; each team's rows are created as it forms.
      const released = await ClassmojiService.assignment.publishReleased(repositoryId);
      if ((released?.count ?? 0) > 0) outcome.changed = true;

      return withNotes(
        { success: `${terms.Repo} published! Students can now form teams.` },
        unassigned
      );
    } else {
      // Instructor-assigned teams. No team repositories exist here (the
      // re-publish above returned), so a repository with no tag is refused.
      if (await needsTeamTag(repository, () => existingRepos.length)) {
        return teamTagRefusal(terms.repo);
      }
      // A team of learners only can own no repository (create_git_repos
      // passes it over), so it is neither sent nor counted.
      const withoutGitMember = await ClassmojiService.team.findTeamIdsWithoutGitMember(
        repository.classroom_id
      );
      const teams = (
        await ClassmojiService.team.findByTagId(repository.classroom_id, repository.tag_id)
      ).filter(team => !withoutGitMember.has(team.id));

      // No teams tagged yet (or only teams of learners) — same pre-term staging case as the INDIVIDUAL
      // branch above. Publish the container; team repos are created by Sync once
      // the teams exist.
      if (teams.length === 0) {
        await publish();

        return withNotes(
          { success: `${terms.Repo} published! Team ${terms.repos} are created once teams exist.` },
          unassigned
        );
      }

      const waiting = await publishedAheadOfRelease();
      if (waiting) return waiting;

      numReposToCreate = teams.length;
      numIssuesToCreate =
        repository.assignments.filter(assignment => releasedToRepos(assignment, new Date()))
          .length * teams.length;
      _numStudents = teams.length;

      Tasks.createRepositoriesTask.trigger(
        {
          logins: teams.map(team => team.slug),
          assignmentTitle: repository.title,
          org: classroomSlug,
          sessionId,
        },
        { concurrencyKey: classroomSlug }
      );

      // Publish = "make available to students" — flip visibility immediately
      // (see the INDIVIDUAL branch above). Team repos provision in the
      // background; the repository stays visible regardless.
      await publish();
    }

    const accessToken = await auth.createPublicToken({
      scopes: {
        read: {
          tags: [`session_${sessionId}`],
        },
      },
    });

    return withNotes(
      {
        triggerSession: {
          accessToken,
          id: sessionId,
          numReposToCreate: numReposToCreate * 2, // multiply by 2 to handle gh and cf creation
          numIssuesToCreate: numIssuesToCreate, // publish does not create issues
        },
      },
      skippedNoGitLab > 0 ? skippedNote(skippedNoGitLab) : null,
      unassigned
    );
  } catch (error: unknown) {
    console.error(error);
    throw error;
  }
};

/**
 * Publish one assignment, and whatever it needs to be reachable.
 *
 * A REPO assignment is not open to students until its repositories exist, so
 * an unpublished repository is published first (which provisions them). A
 * repository that is already published is left alone: its repos are on GitHub
 * and other assignments may be submitting through them, so re-publishing would
 * be a no-op at best. Quiz and form assignments have nothing to provision.
 *
 * `release_at` still gates visibility independently, so publishing an
 * assignment dated in the future marks it released without exposing it early.
 */
export const publishAssignmentAndRepository = async (
  classroomSlug: string,
  classroomId: string,
  assignmentId: string,
  userId: string | null = null
) => {
  const assignment = await ClassmojiService.assignment.findByIdInClassroom(
    assignmentId,
    classroomId
  );
  invariant(assignment != null, 'Assignment not found');
  // A quiz's assignment is published only where the classroom shows quizzes
  // (the quiz screens' own gate): elsewhere it is not there to publish, and a
  // publish tells the class.
  if (assignment.type === 'QUIZ' && !(await quizzesVisibleOrThrow(classroomId))) {
    throw new Response('Not Found', { status: 404 });
  }

  let repoResult: Awaited<ReturnType<typeof publishAssignment>> | null = null;
  let assignmentPublished = false;

  if (assignment.type === 'REPO' && assignment.repository_id) {
    const repository = await ClassmojiService.repository.findById(assignment.repository_id);
    if (repository && !repository.is_published) {
      // The assignment is published before its repository, not after: student
      // repos are made only once an assignment on the repository is released
      // (`studentReposDue`), and the repository publish reads that from the
      // database. Published second, an undated assignment would still be a
      // draft when the repos are decided, and none would be made. The
      // template is checked first, so a repository that cannot be published
      // still leaves the assignment a draft.
      const templateCheck = await ClassmojiService.repository.checkTemplate(
        repository.template,
        classroomId
      );
      if (!templateCheck.ok) return { error: templateCheck.error };
      // Then the tag rule (needsTeamTag), which the repository publish below
      // would also refuse on: refused here first, so the assignment stays a
      // draft. One with team repositories goes on to the repository publish
      // (its template having passed the check above).
      const teamRepositories = () =>
        ClassmojiService.gitRepo
          .findByRepository(classroomSlug, repository.id)
          .then(repos => repos.length);
      if (await needsTeamTag(repository, teamRepositories)) {
        const classroom = await ClassmojiService.classroom.findById(classroomId);
        return teamTagRefusal(gitTerms(classroom?.git_organization?.provider === 'GITLAB').repo);
      }
      await ClassmojiService.assignment.publish(assignmentId);
      assignmentPublished = true;
      repoResult = await publishAssignment(
        classroomSlug,
        classroomId,
        assignment.repository_id,
        userId
      );
    }
  }

  // The repository could not be published (its template is missing or
  // unreachable): leave the assignment a draft too, since it would open to
  // students with nothing to submit through.
  if (repoResult && 'error' in repoResult) return repoResult;

  // A quiz's assignment publishes through the one quiz publish function
  // (assignment.publish routes it), which tells the class once.
  if (!assignmentPublished) await ClassmojiService.assignment.publish(assignmentId);

  // The quiz screens' warning, on this publish path too: a quiz whose every
  // linked source document is still a draft cannot be started yet.
  if (
    assignment.type === 'QUIZ' &&
    assignment.quiz_id &&
    (await ClassmojiService.quizAssignment.quizSourceMaterialAllDraft(assignment.quiz_id))
  ) {
    return {
      info: `Quiz "${assignment.title}" published. All source material is still draft; students will not be able to start this quiz.`,
    };
  }

  // Provisioning started: hand back the trigger session alone, exactly as the
  // repository publish does. Adding a `success` here would pop a "published"
  // toast (useNotifiedFetcher watches that key) while the repos are still being
  // created, and the progress modal is the honest feedback for that.
  if (repoResult && 'triggerSession' in repoResult) {
    return repoResult;
  }

  // The repository was already published, so publishing this assignment cut no
  // repos and nothing chained into opening its issues. Open them here: only
  // the first assignment on a repository gets them for free, when its repos are
  // created. Scoped to this assignment so its siblings are left alone. The
  // same operation the edit form and the MCP tools run.
  if (assignment.type === 'REPO' && assignment.repository_id) {
    let opened;
    try {
      opened = await openAssignmentInExistingRepos({ classroomId, assignmentId });
    } catch (error: unknown) {
      console.error('[admin.repos] Opening the assignment in student repos failed:', error);
      const classroom = await ClassmojiService.classroom.findById(classroomId);
      const terms = gitTerms(classroom?.git_organization?.provider === 'GITLAB');
      return {
        error: `Assignment "${assignment.title}" published, but it could not be added to student ${terms.repos}. Use Sync to try again.`,
      };
    }

    if (opened.queued > 0) {
      const accessToken = await auth.createPublicToken({
        scopes: { read: { tags: [`session_${opened.sessionId}`] } },
      });

      return {
        triggerSession: {
          accessToken,
          id: opened.sessionId,
          numReposToCreate: 0,
          numIssuesToCreate: 2 * opened.queued, // gh + cf per issue
        },
      };
    }
  }

  // Published ahead of its release date, with its repository: say when it
  // opens (the repository publish's note) rather than only "published".
  const note = repoResult && 'info' in repoResult ? repoResult.info : undefined;
  return {
    success: `Assignment "${assignment.title}" published`,
    ...(note ? { info: note } : {}),
  };
};

/**
 * The Sync button: create missing student/team repos and add released
 * assignments to repos that lack them (`syncRepository`, shared with MCP
 * `repo_sync`). `classroomId` scopes the body-supplied repository — see
 * `publishAssignment`. The counts are doubled for the progress bar, which
 * counts a Github step and a database step per item.
 */
export const syncAssignment = async (
  _classroomSlug: string,
  classroomId: string,
  repositoryId: string,
  _userId: string | null = null
) => {
  const { sessionId, reposToCreate, assignmentsToAdd } = await syncRepository({
    classroomId,
    repositoryId,
    sessionId: nanoid(),
  });

  const accessToken = await auth.createPublicToken({
    scopes: {
      read: {
        tags: [`session_${sessionId}`],
      },
    },
  });

  return {
    triggerSession: {
      accessToken,
      id: sessionId,
      numReposToCreate: reposToCreate * 2,
      numIssuesToCreate: assignmentsToAdd * 2,
    },
  };
};
