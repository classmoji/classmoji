import { AbortTaskRunError, task, logger } from '@trigger.dev/sdk';
import {
  ClassmojiService,
  getGitProvider,
  ensureClassroomTeam,
  type GitHubProvider,
  type GitLabProvider,
} from '@classmoji/services';
import {
  classSpecificRepoName,
  gitTerms,
  releasedToRepos,
  repoNameMax,
  studentReposDue,
  titleToIdentifier,
  resolveTemplateRef,
  repoNamespace,
  parseGitlabId,
  scopeGitlabId,
  teamsNamespace,
} from '@classmoji/utils';
import { addAssignmentToRepo } from './gitRepoAssignment.ts';
import { updateRepository, type UpdateRepositoryPayload } from '../helpers/updateRepository.ts';
import {
  createOrFindRepository,
  setUpRepository,
  type CreateRepositoryPayload,
} from '../helpers/createRepository.ts';
import { provisionAutogradeWorkflowForRepo } from './autograde.ts';
import {
  reportFailureReason,
  reportSkipped,
  reportStatus,
  type FailureReason,
} from '../helpers/progress.ts';
import { publishAssignment } from '../helpers/publishAssignment.ts';
import { ensureGitInstallation, GitAppNotInstalledError } from '../helpers/gitInstallation.ts';
import { withDatabaseRetry } from '../helpers/databaseRetry.ts';
import { isTransientGitError, retryOnGitBlip } from '../helpers/gitRetry.ts';
import {
  appPermissionDeniedMessage,
  githubAccountGoneMessage,
  githubAccountSuspendedMessage,
  isAppPermissionDenied,
  isUserSuspended,
  isForeignKeyViolation,
  isRepoNotFound,
  isRepoOwnerConflict,
  repoMissingMessage,
  repoNameTakenMessage,
  repoNameTooLongMessage,
  teamNotOwnMessage,
  repositoryDeletedMessage,
  templateNotFoundMessage,
} from '../helpers/gitErrors.ts';

type GitOrganizationLike = Parameters<typeof getGitProvider>[0] & { login: string | null };

/** The permission a team (or a student) gets on its own repositories. */
const TEAM_REPO_PERMISSION = 'maintain';
type RepositoryType = 'INDIVIDUAL' | 'GROUP';

interface RepositoryAssignmentRecord {
  id: string;
  title: string;
  body?: string | null;
  description?: string | null;
  release_at: Date | string | null;
  is_published?: boolean;
  submission_mode?: 'ISSUE' | 'REPO' | null;
}

interface RepositoryRecord {
  id: string;
  title: string;
  slug: string | null;
  type: RepositoryType;
  template: string;
  project_template_id: string | null;
  assignments: RepositoryAssignmentRecord[];
}

interface StudentRecord {
  id: string;
  login: string | null;
  /**
   * The student's username on the classroom's git provider, when it differs
   * from `login`: on GitLab, their GitLab username (`login` holds the Github
   * one whenever Github is connected). Repo names and repo access use this.
   */
  git_login?: string;
}

interface TeamRecord {
  id: string;
  slug: string;
  /** The team's provider (null on rows made before it was stored). */
  provider?: string | null;
  /** The Github team id: the team's Github team is found by it. */
  provider_id?: string | null;
}

interface ClassroomRecord {
  id: string;
  slug: string;
  /** GitLab: the class subgroup. Null on Github. */
  git_namespace?: string | null;
  git_organization: GitOrganizationLike;
}

/**
 * The classroom a per-repo run is handed: only the fields those runs read. The
 * full record carries its settings, including any API keys the instructor
 * saved, and a run's payload is stored and shown in the Trigger dashboard.
 */
const toTaskClassroom = (classroom: ClassroomRecord): ClassroomRecord => ({
  id: classroom.id,
  slug: classroom.slug,
  git_namespace: classroom.git_namespace,
  git_organization: classroom.git_organization,
});

interface RepositoryTaskContext {
  ctx: {
    run: {
      tags?: string[];
    };
  };
}

interface CreateRepositoriesTaskPayload {
  logins: string[];
  assignmentTitle: string;
  org: string;
  sessionId: string;
  /**
   * Provision repos WITHOUT writing any publish state. Set by the join path
   * (activateMembership), where a student accepting an org invite must never
   * decide what is published: the trailing repository `setPublished(true)`
   * would re-publish a repo the instructor unpublished while the run sat in
   * the concurrency-1 queue — notifying the whole roster — and the assignment
   * release below would flip drafts whose `release_at` has already passed. A
   * joiner receives what is already published and publishes nothing itself.
   * Omitted on the instructor-driven publish/sync paths, which rely on both
   * side effects (the daily release cron publishes the repository this way).
   */
  provisionOnly?: boolean;
  /**
   * Who the trailing publish notifies (`repository.setPublished`): every
   * student when omitted (Publish, Sync); only students with a git login when
   * the release job publishes.
   */
  notify?: 'students' | 'students_with_git_login';
}

interface StandardCreateRepositoryTaskPayload extends Omit<CreateRepositoryPayload, 'classroom'> {
  classroom: ClassroomRecord;
  repository: RepositoryRecord;
  student?: StudentRecord;
  team?: TeamRecord;
  /** See CreateRepositoriesTaskPayload.provisionOnly. */
  provisionOnly?: boolean;
  /**
   * The class-specific name (`classSpecificRepoName`) to create the repo under
   * when `repoName` is not free for this student or team (`gitRepo.claim`).
   * Absent when the student or team already has a row here: its stored name
   * is `repoName`.
   */
  fallbackRepoName?: string;
  /**
   * Ignored and dropped. Runs queued before each run minted its own token
   * still carry one, possibly expired; setUpRepository mints a fresh one.
   */
  token?: string;
}

interface LegacyCreateRepositoryTaskPayload {
  organization: ClassroomRecord;
  assignment: RepositoryAssignmentRecord & {
    repository: RepositoryRecord;
  };
  repoName: string;
  templateOwner: string;
  templateRepo: string;
  student?: StudentRecord;
}

type CreateRepositoryTaskPayload =
  | StandardCreateRepositoryTaskPayload
  | LegacyCreateRepositoryTaskPayload;

interface AddCollaboratorsToRepoTaskPayload {
  repository: RepositoryRecord;
  classroom: ClassroomRecord;
  repoName: string;
  student?: StudentRecord;
  team?: TeamRecord;
}

interface CreateProjectForRepoTaskPayload {
  classroom: ClassroomRecord;
  repository: RepositoryRecord;
  repoName: string;
  repoId: string;
  team?: TeamRecord | null;
}

interface CreateProjectsForModuleTaskPayload {
  repositoryId: string;
  classroomSlug: string;
}

const isLegacyCreateRepositoryPayload = (
  payload: CreateRepositoryTaskPayload
): payload is LegacyCreateRepositoryTaskPayload => {
  return 'organization' in payload;
};

/**
 * The payload without the installation token that runs queued before each
 * run minted its own still carry, so it is not forwarded into child payloads.
 */
const withoutQueuedToken = ({
  token: _queuedToken,
  ...payload
}: StandardCreateRepositoryTaskPayload): StandardCreateRepositoryTaskPayload => payload;

/** The task ids, and the sources of the system rows their changes get. */
const CREATE_REPOS_SOURCE = 'create_git_repos';
const CREATE_REPO_SOURCE = 'gh-create_git_repo';

export const createRepositoriesTask = task({
  id: CREATE_REPOS_SOURCE,
  queue: {
    concurrencyLimit: 1,
  },
  // A Github blip before the fan-out (installation check, org lookup) used to
  // end the whole batch, and on the join path the student got no repository.
  // Safe to repeat: each child resumes a half-made repository (see
  // gh-create_git_repo for what a stop between create and claim leaves).
  ...retryOnGitBlip,
  run: async (payload: CreateRepositoriesTaskPayload) => {
    const { logins, assignmentTitle, org, sessionId, provisionOnly, notify } = payload;
    const uniqueLogins = [...new Set(logins.map(login => login.trim()).filter(Boolean))];

    const repository = await ClassmojiService.repository.findBySlugAndTitle(org, assignmentTitle);
    const loadedClassroom = await ClassmojiService.classroom.findBySlug(org);

    if (!repository || !loadedClassroom || !loadedClassroom.git_organization.login) {
      throw new Error(`Unable to load repository or classroom for ${org}/${assignmentTitle}`);
    }

    // Student repos are made when the repository's first assignment is
    // released, not when it is published (`studentReposDue`): until then a
    // student would hold the starter code of work that has not opened. Decided
    // here, the one task every surface creates repos through (Publish, Sync,
    // the release job, MCP, a student joining), so none can run ahead of it.
    // Publishing still publishes: the repository is announced now and its
    // repos follow at the release. A joiner counts published assignments
    // only, as below: releasing a draft is not theirs to do.
    const allAssignments = repository.assignments ?? [];
    const reposDue = provisionOnly
      ? allAssignments.length === 0 ||
        allAssignments.some(
          assignment => assignment.is_published === true && releasedToRepos(assignment, new Date())
        )
      : studentReposDue(allAssignments, new Date());
    if (!reposDue) {
      logger.info('No assignment released yet; student repos wait for the first release', {
        classroomSlug: org,
        repositoryId: repository.id,
        requested: uniqueLogins.length,
      });
      if (!provisionOnly) {
        await ClassmojiService.repository.setPublished(repository.id, true, loadedClassroom.id, {
          notify: notify ?? 'students',
        });
      }
      return { created: 0, deferred: true };
    }

    // A Github org whose installation id went NULL is repaired here, ONCE, before
    // anything builds a provider or fans out per-student runs. When the app is
    // genuinely gone the run ends with one actionable error instead of N child
    // runs all failing on "GitHub provider requires github_installation_id".
    let gitOrganization: typeof loadedClassroom.git_organization;
    try {
      gitOrganization = await ensureGitInstallation(loadedClassroom.git_organization, {
        source: CREATE_REPOS_SOURCE,
      });
    } catch (error: unknown) {
      if (error instanceof GitAppNotInstalledError) {
        logger.error('Github App installation missing; no repositories created', {
          classroomSlug: org,
          repositoryTitle: assignmentTitle,
          status: error.status,
        });
        throw new AbortTaskRunError(error.message);
      }
      throw error;
    }
    const classroom = { ...loadedClassroom, git_organization: gitOrganization };
    const payloadClassroom = toTaskClassroom(classroom);

    // A template stored without an owner belongs to the classroom's own org,
    // which is where templates live. Splitting blindly used to leave the repo
    // half undefined and fail once per student on a URL that named no field.
    const templateRef = resolveTemplateRef(repository.template, classroom.git_organization.login);
    if (!templateRef) {
      const templateTerms = gitTerms(classroom.git_organization.provider === 'GITLAB');
      throw new Error(
        `Assignment "${repository.title}" has no usable template ${templateTerms.repo} ` +
          `(template is "${repository.template ?? ''}"). Set it to owner/name, ` +
          `or to a ${templateTerms.repo} in ${classroom.git_organization.login}.`
      );
    }
    const { owner: templateOwner, repo: templateRepo } = templateRef;
    // Students with a git login on the classroom's provider, read as such: a
    // learner an LMS launch enrolled is no row (nobody can name them by login,
    // and they have no account to own a repo), so they cost this run nothing.
    const students: StudentRecord[] =
      await ClassmojiService.classroomMembership.findStudentsWithGitLogin(classroom.id);
    const studentByLogin = new Map(students.map(student => [student.login, student]));
    // By slug, for the team recipients: one lookup each, whatever the class
    // size. A team of learners only (members, none with a git account on the
    // classroom's provider) can own no repository and is passed over; an
    // empty team still gets one, ready for its members.
    const teams: TeamRecord[] =
      repository.type === 'INDIVIDUAL'
        ? []
        : await ClassmojiService.team.findByClassroomId(classroom.id);
    const withoutGitMember =
      repository.type === 'INDIVIDUAL'
        ? new Set<string>()
        : await ClassmojiService.team.findTeamIdsWithoutGitMember(classroom.id);
    const teamBySlug = new Map(
      teams.filter(team => !withoutGitMember.has(team.id)).map(team => [team.slug, team])
    );

    // GitLab: projects are named after, and shared with, each student's GitLab
    // username on the classroom's server, which is their `login` here.
    const isGitLab = classroom.git_organization.provider === 'GITLAB';
    const gitlabIndividual = isGitLab && repository.type === 'INDIVIDUAL';

    // No installation token in the payloads: each run mints its own. One
    // minted here expired an hour later however long the runs queued, and sat
    // in every payload on the dashboard.
    const gitProvider = getGitProvider(classroom.git_organization);
    const githubOrganization = await gitProvider.getOrganization(classroom.git_organization.login);
    const organizationGithubPlan = githubOrganization.plan?.name ?? 'free';

    // Use slug if available, otherwise generate from title
    const repositorySlug = repository.slug || titleToIdentifier(repository.title);

    // A student or team that already has a repo here keeps the name stored in
    // its row (it may be the class-specific one), so a re-run heals that repo
    // and never makes a second one under the usual name.
    const existingRepos = await ClassmojiService.gitRepo.storedNames(classroom.id, repository.id);
    // The first stored row per owner, as a scan of the rows would find it.
    const storedByOwner = new Map<string, string>();
    for (const row of existingRepos) {
      const key = row.student_id ? `s:${row.student_id}` : row.team_id ? `t:${row.team_id}` : null;
      if (key && !storedByOwner.has(key)) storedByOwner.set(key, row.name);
    }
    const storedNameFor = (owner: { student?: StudentRecord; team?: TeamRecord }) =>
      owner.student
        ? storedByOwner.get(`s:${owner.student.id}`)
        : owner.team
          ? storedByOwner.get(`t:${owner.team.id}`)
          : undefined;

    const reposData = uniqueLogins.flatMap(login => {
      // GitLab lowercases project paths; keep the stored name identical. (A
      // team's slug is already a lowercase GitLab path.)
      let repoName = isGitLab
        ? `${repositorySlug}-${login}`.toLowerCase()
        : `${repositorySlug}-${login}`;
      // What follows the repository's slug: the login, the Gitlab username or
      // the team slug.
      let ownerPart = login;
      let gitlabStudent: StudentRecord | undefined;
      if (gitlabIndividual) {
        const student = studentByLogin.get(login);
        const gitLogin = student?.login;
        if (!student || !gitLogin) {
          logger.warn('Skipping repo creation for unknown student login', {
            classroomSlug: org,
            repositoryId: repository.id,
            login,
          });
          return [];
        }
        // GitLab lowercases project paths; keep the stored name identical.
        repoName = `${repositorySlug}-${gitLogin}`.toLowerCase();
        ownerPart = gitLogin;
        gitlabStudent = { ...student, git_login: gitLogin };
      }
      const data: StandardCreateRepositoryTaskPayload = {
        repoName,
        classroom: payloadClassroom,
        repository,
        templateOwner,
        templateRepo,
        organizationGithubPlan,
        provisionOnly,
      };

      if (repository.type === 'INDIVIDUAL') {
        data.student = gitlabStudent ?? studentByLogin.get(login);
        if (!data.student) {
          logger.warn('Skipping repo creation for unknown student login', {
            classroomSlug: org,
            repositoryId: repository.id,
            repoName,
            login,
          });
          return [];
        }
      } else {
        data.team = teamBySlug.get(login);
        if (!data.team) {
          logger.warn('Skipping repo creation for unknown team slug, or a team of learners only', {
            classroomSlug: org,
            repositoryId: repository.id,
            repoName,
            login,
          });
          return [];
        }
      }

      const storedName = storedNameFor(data);
      if (storedName) {
        data.repoName = storedName;
      } else {
        data.fallbackRepoName = classSpecificRepoName(
          repositorySlug,
          classroom.slug,
          ownerPart,
          isGitLab
        );
      }

      const tags = [`session_${sessionId}`, `classroom_${org}`];

      return [
        {
          payload: data,
          options: {
            tags,
            concurrencyKey: org,
          },
        },
      ];
    });

    if (reposData.length === 0) {
      logger.info('No valid recipients for repository creation', {
        classroomSlug: org,
        repositoryId: repository.id,
        requested: logins.length,
      });
      return { created: 0 };
    }

    await createRepositoryTask.batchTriggerAndWait(reposData);

    // Join-time provisioning never writes publish state — see provisionOnly.
    if (!provisionOnly) {
      await ClassmojiService.repository.setPublished(repository.id, true, classroom.id, {
        notify: notify ?? 'students',
      });
    }
  },
});

export const createRepositoryTask = task({
  id: CREATE_REPO_SOURCE,
  // Per classroom (the batch passes `concurrencyKey: org`). Was 6: 90 days of
  // production (Nov 2026) showed ~19s per repo, no Github rate limiting, and
  // big classes waiting in the queue (170 repos took 9 minutes). 8 keeps an
  // org's content-creating writes around 50-75/min, under Github's ~80/min
  // secondary limit; throttling, if it comes, is retried (retryOnGitBlip).
  queue: {
    concurrencyLimit: 8,
  },
  // Copying a multi-gigabyte template (an Unreal project, say) is a full
  // download plus an upload in several parts; the project-wide 15 minutes is
  // not enough for it. Normal templates finish in seconds either way.
  maxDuration: 3600,
  // A Github or network blip (a push dropped, github.com unreachable, a 5xx)
  // retries with backoff; anything else still fails once. Safe to repeat: a
  // claimed repo is found again through its row (one per student or team),
  // and setUpRepository resumes a half-made one. A stop between the create and
  // the claim leaves an empty repo with no row under the usual name; the retry
  // may not claim it, so it uses the class-specific name and the empty one is
  // left over.
  ...retryOnGitBlip,
  // eslint-disable-next-line no-unused-vars -- pre-existing, kept as found when lint moved to oxlint
  run: async (payload: CreateRepositoryTaskPayload, { ctx }: RepositoryTaskContext) => {
    try {
      // NOTE: this branch rebuilds the standard payload field-by-field and so
      // silently DROPS `provisionOnly` — a legacy payload always normalizes to
      // the publish-writing behaviour. Harmless today because nothing that emits
      // the legacy shape is join-triggered (activateMembership goes through
      // createRepositoriesTask, which builds the standard payload directly). If
      // you ever route join-time provisioning through a legacy payload, forward
      // the flag here or the joiner will re-publish repos and release drafts.
      let normalizedPayload: StandardCreateRepositoryTaskPayload = isLegacyCreateRepositoryPayload(
        payload
      )
        ? await (async (): Promise<StandardCreateRepositoryTaskPayload> => {
            const classroom = payload.organization;
            const repository = payload.assignment.repository;
            const gitProvider = getGitProvider(classroom.git_organization);
            const orgLogin = classroom.git_organization.login;

            if (!orgLogin) {
              throw new Error('Missing Git organization login');
            }

            const githubOrganization = await gitProvider.getOrganization(orgLogin);

            return {
              classroom,
              repository,
              repoName: payload.repoName,
              templateOwner: payload.templateOwner,
              templateRepo: payload.templateRepo,
              organizationGithubPlan: githubOrganization.plan?.name ?? 'free',
              student: payload.student,
            };
          })()
        : withoutQueuedToken(payload);
      const { classroom } = normalizedPayload;
      // Who the repo is for, in the status line the instructor sees.
      const who =
        normalizedPayload.student?.git_login ||
        normalizedPayload.student?.login ||
        normalizedPayload.team?.slug ||
        normalizedPayload.repoName;

      // The run was queued from a repository row that may have been deleted
      // since (an instructor removing it while repos are still being made).
      // Stop before creating anything on Github or GitLab for it.
      const stillExists = await withDatabaseRetry(() =>
        ClassmojiService.repository.findById(normalizedPayload.repository.id)
      );
      if (!stillExists) {
        await reportFailureReason('repository_deleted');
        throw new AbortTaskRunError(
          repositoryDeletedMessage(normalizedPayload.repository.title, normalizedPayload.repoName)
        );
      }

      await reportStatus(`Creating ${normalizedPayload.repoName}`);

      // The student's or team's own repo when they already have one; otherwise
      // created and claimed under the usual name, or the class-specific one
      // when the usual name is not free. From here on the payload carries the
      // name used. Nothing below runs on a repo this run has not claimed.
      const claimed = await createAndClaim(normalizedPayload);
      normalizedPayload = claimed.payload;
      const studentRepo = claimed.row;

      if ((await setUpRepository(normalizedPayload)) === 'set_up_elsewhere') {
        // Another run for this student or team is setting the repo up right
        // now. That run gives access, marks it ready and opens its
        // assignments; this one does none of it, and fails nothing.
        await reportSkipped('set_up_elsewhere');
        return;
      }

      // GitLab: pushes reach Classmoji through a project hook (Github's come
      // through the App). Added after the template setup pushes above, so
      // those never count as a submission. Best-effort: a missing hook only
      // means pushes aren't tracked, which recordExistingPush later backfills.
      if (classroom.git_organization.provider === 'GITLAB') {
        const url = ClassmojiService.gitlabInstance.webhookUrl(
          classroom.git_organization.gitlab_instance_id
        );
        const secret = ClassmojiService.gitlabInstance.webhookSecret(
          classroom.git_organization.gitlab_instance_id
        );
        const namespace = repoNamespace(classroom);
        if (url && secret && namespace) {
          try {
            await (
              getGitProvider(classroom.git_organization) as GitLabProvider
            ).ensureProjectPushHook(namespace, normalizedPayload.repoName, url, secret);
          } catch (error: unknown) {
            logger.warn('Could not add the Gitlab push webhook', {
              repoName: normalizedPayload.repoName,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } else {
          logger.warn('GITLAB_WEBHOOK_URL/SECRET not set: pushes to this project are not tracked', {
            repoName: normalizedPayload.repoName,
          });
        }
      }

      // Provision the autograding workflow for this fresh repo (best-effort,
      // never throws). Done here rather than via the template repo so repo
      // creation can't be coupled to the App's `workflows` permission.
      await provisionAutogradeWorkflowForRepo({
        repositoryId: normalizedPayload.repository.id,
        repoName: normalizedPayload.repoName,
        classroomSlug: classroom.slug,
        gitOrganization: classroom.git_organization,
        repoOwner: repoNamespace(classroom),
      });

      // The steps below run here rather than as waited-on child runs. Each wait
      // hands this run's slot to the next queued repo, so every repo stalled at
      // every step and they all finished together at the end; done inline, a
      // repo is finished a few seconds after it starts.

      await reportStatus(`Giving ${who} access`);
      // Without this the student has a repo they can't open; fail the run.
      await addCollaboratorsToRepo(normalizedPayload);

      // Everything the student needs is done: the repo is ready, and only now
      // do Sync and the release job count it and open assignments in it. Set
      // once (a retry leaves the time as it is). The project board below is
      // optional, and the assignments are opened here or, failing that, by
      // Sync, in a repo that is ready.
      await withDatabaseRetry(() => ClassmojiService.gitRepo.markSetupFinished(studentRepo.id));

      if (
        normalizedPayload.repository.type === 'GROUP' &&
        // Github Projects boards have no GitLab counterpart.
        classroom.git_organization.provider === 'GITHUB' &&
        normalizedPayload.repository.project_template_id &&
        !studentRepo.project_id
      ) {
        await reportStatus(`Setting up the project board for ${who}`);
        await createProjectForRepo({
          classroom,
          repository: normalizedPayload.repository,
          repoName: normalizedPayload.repoName,
          repoId: studentRepo.id,
          team: normalizedPayload.team,
        });
      }

      // A joining student gets issues for assignments that are ALREADY
      // published; releasing on their behalf is not theirs to do. Without the
      // extra predicate a joiner would accelerate the nightly cron and release
      // any draft whose release_at has passed. Instructor-driven runs keep the
      // release semantics the daily cron and Publish depend on. An assignment
      // with no release date goes out once published (releasedToRepos).
      const filteredAssignments = normalizedPayload.repository.assignments.filter(
        assignment =>
          releasedToRepos(assignment, new Date()) &&
          (!normalizedPayload.provisionOnly || assignment.is_published === true)
      );

      if (filteredAssignments.length) {
        await reportStatus(`Adding assignments for ${who}`);
        // Every assignment is attempted; then a missing row fails the run, since
        // it reads "not released" for this student (a re-run skips rows that
        // already exist).
        const failures: unknown[] = [];
        for (const assignment of filteredAssignments) {
          try {
            await addAssignmentToRepo(
              {
                assignment,
                studentRepo,
                repoName: normalizedPayload.repoName,
                organization: normalizedPayload.classroom.git_organization,
              },
              { source: CREATE_REPO_SOURCE }
            );
          } catch (error: unknown) {
            failures.push(error);
          }
        }
        if (failures.length) throw failures[0];

        if (!normalizedPayload.provisionOnly) {
          for (const assignment of filteredAssignments) {
            await publishAssignment(assignment.id);
          }
        }
      }
    } catch (error: unknown) {
      logger.error('Error creating gitRepo', { error });
      // The template is gone or unreadable: the instructor's to fix, and no
      // retry changes it. Only when git named the template: the student
      // repository can be "not found" too, just after it was created.
      if (isRepoNotFound(error, `${payload.templateOwner}/${payload.templateRepo}`)) {
        await reportFailureReason('template_not_found');
        throw new AbortTaskRunError(
          templateNotFoundMessage(`${payload.templateOwner}/${payload.templateRepo}`)
        );
      }
      if (isTransientGitError(error)) await reportFailureReason('github_unreachable');
      throw error;
    }
  },
});

/**
 * Adds a student to their Github repo by their stored login, without trusting
 * it: a login goes stale when its owner renames, and a released one can be
 * claimed by someone else. Github's reply names who it invited, by id, so the
 * usual add costs no extra call. Only when the add fails, or invites someone
 * other than the student, is the student's current login looked up by id.
 *
 * Returns false when Github no longer has the student's account.
 */
const addStudentToGithubRepo = async (
  provider: GitHubProvider,
  org: string,
  repo: string,
  student: { id: string; login: string }
): Promise<boolean> => {
  const accountId = await ClassmojiService.user.githubAccountId(student.id);
  let failure: unknown = null;
  try {
    const invite = await provider.addCollaborator(org, repo, student.login, TEAM_REPO_PERMISSION);
    // No invitation (they already had access) or no id to compare: nothing to check.
    if (!accountId || !invite?.inviteeId || String(invite.inviteeId) === accountId) return true;
    // The stored login now belongs to someone else: withdraw their invitation.
    await provider.deleteRepoInvitation(org, repo, invite.id);
    logger.warn('Stored Github login belongs to another account; invitation withdrawn', {
      repo: `${org}/${repo}`,
      userId: student.id,
    });
  } catch (error: unknown) {
    // A login Github cannot add (renamed or deleted) answers 403 or 404.
    const status = (error as { status?: unknown })?.status;
    if (!accountId || (status !== 404 && !isAppPermissionDenied(error))) throw error;
    failure = error;
  }

  const login = await ClassmojiService.user.currentGithubLogin(provider, student.id, student.login);
  if (!login) return false;
  if (login === student.login) {
    // Still the student's login, so the refusal was about something else.
    throw failure ?? new Error(`Github invited someone other than ${login} to ${org}/${repo}`);
  }
  await provider.addCollaborator(org, repo, login, TEAM_REPO_PERMISSION);
  return true;
};

/** Gives the student (or team) and the assistants access to the repo. */
export const addCollaboratorsToRepo = async (payload: AddCollaboratorsToRepoTaskPayload) => {
  try {
    const { repository, classroom, repoName } = payload;
    const gitOrgLogin = classroom.git_organization.login;

    if (!gitOrgLogin) {
      throw new Error('Missing Git organization login');
    }

    const gitProvider = getGitProvider(classroom.git_organization);

    // GitLab: the student joins their own project as Developer; a team
    // project is shared with the team's subgroup, so its members (and later
    // member changes) get Developer access. Staff are members of the class
    // subgroup and inherit every project in it, so there is no assistants
    // team to add.
    if (classroom.git_organization.provider === 'GITLAB') {
      const namespace = repoNamespace(classroom);
      if (repository.type !== 'INDIVIDUAL') {
        const teamsParent = teamsNamespace(classroom);
        if (!namespace || !teamsParent || !payload.team?.slug) {
          throw new Error(`Missing class subgroup or team for repo ${repoName}`);
        }
        await gitProvider.addTeamToRepo(
          namespace,
          repoName,
          `${teamsParent}/${payload.team.slug}`,
          'push'
        );
        return;
      }
      const gitLogin = payload.student?.git_login;
      if (!namespace || !gitLogin) {
        throw new Error(`Missing class subgroup or Gitlab username for repo ${repoName}`);
      }
      await gitProvider.addCollaborator(namespace, repoName, gitLogin, 'push');
      return;
    }

    // Why the run stops once the assistants team has the repo: a student or
    // team that can't be given it never leaves the repo without staff access.
    let stop: { reason: FailureReason; detail?: string; message: string } | null = null;

    if (repository.type === 'INDIVIDUAL') {
      if (!payload.student?.login) {
        throw new Error(`Missing student login for repo ${repoName}`);
      }

      const added = await addStudentToGithubRepo(
        gitProvider as GitHubProvider,
        gitOrgLogin,
        repoName,
        { id: payload.student.id, login: payload.student.login }
      );
      if (!added) {
        stop = {
          reason: 'github_account_gone',
          message: githubAccountGoneMessage(payload.student.login, repoName),
        };
      }
    } else {
      if (!payload.team?.slug) {
        throw new Error(`Missing team slug for repo ${repoName}`);
      }

      // Only the team's own Github team, found by the id on its row, is given
      // the repo (under its current slug): a team of the same name may be
      // another class's. A team not linked to one (or whose Github team is
      // gone) stops the run with the repo made and the team without access.
      const own = await ClassmojiService.teamAdmin.checkProviderTeam(
        gitProvider,
        classroom.git_organization,
        payload.team
      );
      if (own.state === 'own') {
        await gitProvider.addTeamToRepo(gitOrgLogin, repoName, own.slug, TEAM_REPO_PERMISSION);
      } else {
        stop = {
          reason: 'team_not_own',
          detail: payload.team.slug,
          message: teamNotOwnMessage(payload.team.slug, repoName, own.state),
        };
      }
    }

    try {
      const team = await ensureClassroomTeam(gitProvider, gitOrgLogin, classroom, 'ASSISTANT');
      await gitProvider.addTeamToRepo(gitOrgLogin, repoName, team.slug, TEAM_REPO_PERMISSION);
    } catch (error: unknown) {
      // The run already stops for the student or team, and that stays its
      // reason, unless a retry or an org owner can still fix this step: a
      // Github blip goes to the retry policy, a missing app permission to the
      // permission message below.
      if (!stop || isTransientGitError(error) || isAppPermissionDenied(error)) throw error;
      logger.error('Could not give the assistants team the repo', {
        repoName,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (stop) {
      await reportFailureReason(stop.reason, stop.detail);
      throw new AbortTaskRunError(stop.message);
    }
  } catch (error: unknown) {
    console.error('Error adding collaborator to repo', error);
    // Github said the app may not do this in the org: only an org owner can
    // fix it, so stop with what they need to do instead of Github's words.
    if (isAppPermissionDenied(error)) {
      await reportFailureReason('permission_denied');
      const org = payload.classroom.git_organization.login ?? 'the organization';
      throw new AbortTaskRunError(appPermissionDeniedMessage(org, payload.repoName));
    }
    // Github suspended the student's account: no retry changes that.
    if (isUserSuspended(error)) {
      await reportFailureReason('github_account_suspended');
      throw new AbortTaskRunError(
        githubAccountSuspendedMessage(payload.student?.login ?? null, payload.repoName)
      );
    }
    throw error;
  }
};

export const addCollaboratorsToRepoTask = task({
  id: 'gh-add_collaborator_to_repo',
  queue: {
    concurrencyLimit: 6,
  },
  // Started fire-and-forget on join: a lost attempt left the student with a
  // 404 on their own repository. Adding a collaborator twice is a no-op.
  ...retryOnGitBlip,
  run: addCollaboratorsToRepo,
});

/** A self-managed GitLab's project ids are stored instance-scoped. */
const storedRepoId = (classroom: ClassroomRecord, providerRepoId: string): string =>
  classroom.git_organization.provider === 'GITLAB'
    ? scopeGitlabId(classroom.git_organization.gitlab_instance_id, providerRepoId)
    : providerRepoId;

/**
 * Who a repo's row is for: the student of an individual repository, the team
 * of a team one.
 */
const repoOwner = (payload: StandardCreateRepositoryTaskPayload) => {
  const isIndividualModule = payload.repository.type === 'INDIVIDUAL';
  return {
    repositoryId: payload.repository.id,
    classroom: payload.classroom,
    student: isIndividualModule ? payload.student : null,
    team: isIndividualModule ? null : payload.team,
  };
};

const gitRepoRecord = (payload: StandardCreateRepositoryTaskPayload, providerId: string) => ({
  ...repoOwner(payload),
  repoName: payload.repoName,
  providerId,
});

/**
 * Sets up the student's or team's own repo when they already have one, or
 * creates one and claims its row for them (`gitRepo.claim`), before anything
 * is pushed to it or shared from it.
 *
 * - An owner with a row: their repo is looked up by the id stored in it, so a
 *   rename is followed (the row takes the new name) and nothing is created.
 *   An owner with two rows (made before the claim existed) is set up with the
 *   first whose repo is still here. Only when the provider answers that no
 *   repo has any of those ids (404) and no row's set-up finished is a new
 *   repo created and the oldest row moved onto it. A finished row whose repo
 *   cannot be reached (gone, out of the app's reach, moved out of the
 *   organization or waiting to be deleted) ends the run (`repo_missing`): it
 *   is never moved, since submissions and pushes are recorded against it.
 * - An owner with no row (or one being moved): the template is checked, then
 *   the repo is created under `payload.repoName` (or found there) and
 *   claimed. Another run for the same owner that claimed first wins: this run
 *   carries on with that repo and deletes the one it made. When the name is
 *   not free for them (another owner's row, or a repo with no row), the same
 *   is done under `payload.fallbackRepoName`. When no name is free, or the
 *   class-specific one is too long, the run ends here (AbortTaskRunError)
 *   with the reason: nothing of the repos found was changed, and no retry
 *   changes that.
 *
 * Returns the payload carrying the name used, and the claimed row.
 */
const createAndClaim = async (payload: StandardCreateRepositoryTaskPayload) => {
  const { classroom } = payload;
  const gitProvider = getGitProvider(classroom.git_organization);
  const namespace = repoNamespace(classroom);
  const isTeam = payload.repository.type !== 'INDIVIDUAL';
  if (!namespace) throw new Error('Missing Git organization login');

  // Retried on a database blip. The repository row can go away meanwhile; its
  // foreign key then refuses the write, and no retry changes that.
  const claimRow = (
    target: StandardCreateRepositoryTaskPayload,
    providerId: string,
    options: Parameters<typeof ClassmojiService.gitRepo.claim>[1]
  ) =>
    withDatabaseRetry(() =>
      ClassmojiService.gitRepo.claim(gitRepoRecord(target, providerId), options)
    ).catch(async (error: unknown) => {
      if (!isForeignKeyViolation(error)) throw error;
      await reportFailureReason('repository_deleted');
      throw new AbortTaskRunError(
        repositoryDeletedMessage(target.repository.title, target.repoName)
      );
    });

  /**
   * Where the repo with this stored id is now: in the class's namespace under
   * `name`, gone (the provider answered 404), or not usable here (moved to
   * another organization or group, or waiting to be deleted). Any other
   * failure throws, and the run's retry policy decides.
   */
  const locate = async (
    storedId: string
  ): Promise<{ state: 'here'; name: string } | { state: 'gone' } | { state: 'missing' }> => {
    let id = storedId;
    if (classroom.git_organization.provider === 'GITLAB') {
      const { instanceId, rawId } = parseGitlabId(storedId);
      if (instanceId !== (classroom.git_organization.gitlab_instance_id ?? null)) {
        throw new Error(`Repo id ${storedId} is not one of this class's Gitlab instance`);
      }
      id = rawId;
    }
    const found = await gitProvider.getRepositoryById(id);
    if (!found) return { state: 'gone' };
    if (found.pendingDeletion || found.namespace.toLowerCase() !== namespace.toLowerCase()) {
      return { state: 'missing' };
    }
    return { state: 'here', name: found.name };
  };

  let replaces: { id: string; providerId: string } | undefined;
  const ownRows = await withDatabaseRetry(() =>
    ClassmojiService.gitRepo.findOwnRows(repoOwner(payload))
  );
  // Usually one row. An owner given two before the claim existed is set up
  // with the first whose repo is still here.
  const located: { row: (typeof ownRows)[number]; where: Awaited<ReturnType<typeof locate>> }[] =
    [];
  for (const row of ownRows) {
    const where = await locate(row.provider_id);
    if (where.state === 'here') {
      const target = { ...payload, repoName: where.name, fallbackRepoName: undefined };
      const claimed = await claimRow(target, row.provider_id, { createdNow: false });
      return { payload: { ...target, repoName: claimed.name }, row: claimed };
    }
    located.push({ row, where });
  }
  if (located.length > 0) {
    const kept = located.find(
      ({ row, where }) => where.state === 'missing' || row.setup_finished_at !== null
    );
    if (kept) {
      await reportFailureReason('repo_missing', kept.row.name);
      throw new AbortTaskRunError(repoMissingMessage(kept.row.name, isTeam));
    }
    // Every row's set-up never finished and its repo is gone: the oldest (the
    // one the claim reads) moves onto a new repo.
    const [{ row: oldest }] = located;
    logger.info('The repo of a row whose set-up never finished is gone; making a new one', {
      repoName: oldest.name,
    });
    replaces = { id: oldest.id, providerId: oldest.provider_id };
  }

  // The check Publish and the MCP run, before a repo is created: a template
  // that is gone or that the app cannot read fails here. A repo that already
  // exists is set up without it (it may hold the template already).
  const template = `${payload.templateOwner}/${payload.templateRepo}`;
  const templateCheck = await withDatabaseRetry(() =>
    ClassmojiService.repository.checkTemplate(template, classroom.id)
  );
  if (!templateCheck.ok) {
    await reportFailureReason('template_not_found');
    throw new AbortTaskRunError(templateNotFoundMessage(template));
  }

  /** Deletes the repo this run made, only while that name still holds it. */
  const deleteMadeRepo = async (repoName: string, id: string) => {
    try {
      if ((await gitProvider.getRepository(namespace, repoName)).id !== id) return;
      await gitProvider.deleteRepository(namespace, repoName);
    } catch (error: unknown) {
      logger.warn('Could not delete the repo made before the existing one was found', {
        repoName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const claimUnder = async (target: StandardCreateRepositoryTaskPayload) => {
    const { id, existed } = await createOrFindRepository(target);
    const providerId = storedRepoId(classroom, id);
    const row = await claimRow(target, providerId, { createdNow: !existed, replaces });
    if (row.provider_id === providerId) return { payload: target, row };

    // Another run for this student or team claimed a repo first: that one is
    // set up, and the empty one this run made is not left behind.
    logger.info('Student or team already has a repo of this repository; using it', {
      repoName: target.repoName,
      ownRepoName: row.name,
    });
    if (!existed) await deleteMadeRepo(target.repoName, id);
    if (row.name === target.repoName) {
      // Their row names the repo this run made: it changed while this ran.
      throw new Error(
        `${target.repoName}: this ${isTeam ? 'team' : 'student'}'s repository changed while it was being created; run Sync again`
      );
    }
    return { payload: { ...target, repoName: row.name, fallbackRepoName: undefined }, row };
  };

  const noFreeName = async (repoNames: string[]) => {
    await reportFailureReason('repo_name_taken', repoNames.join(', '));
    return new AbortTaskRunError(repoNameTakenMessage(repoNames, isTeam));
  };

  try {
    return await claimUnder(payload);
  } catch (error: unknown) {
    if (!isRepoOwnerConflict(error)) throw error;
  }

  const fallback = payload.fallbackRepoName;
  if (!fallback) throw await noFreeName([payload.repoName]);
  const limit = repoNameMax(classroom.git_organization.provider === 'GITLAB');
  if (fallback.length > limit) {
    await reportFailureReason('repo_name_too_long', payload.repoName);
    throw new AbortTaskRunError(repoNameTooLongMessage(payload.repoName, fallback, limit, isTeam));
  }

  logger.info('Repo name is not free for this owner; using the class-specific name', {
    repoName: payload.repoName,
    fallbackRepoName: fallback,
  });
  await reportStatus(`Creating ${fallback}`);
  try {
    return await claimUnder({ ...payload, repoName: fallback, fallbackRepoName: undefined });
  } catch (error: unknown) {
    if (!isRepoOwnerConflict(error)) throw error;
    throw await noFreeName([payload.repoName, fallback]);
  }
};

export const updateRepositoryTask = task({
  id: 'update_git_repo',
  queue: {
    concurrencyLimit: 6,
  },
  // Safe to repeat: the updates branch is force-pushed and an open PR is reused.
  ...retryOnGitBlip,
  run: async (payload: UpdateRepositoryPayload) => {
    // It can take a while; the callout says which repo it's on.
    await reportStatus(`Updating ${payload.repoName}`);
    return updateRepository(payload);
  },
});

/**
 * Create a GitHub Project for a gitRepo by copying from a template
 */
export const createProjectForRepo = async (payload: CreateProjectForRepoTaskPayload) => {
  try {
    return await copyProjectForRepo(payload);
  } catch (error: unknown) {
    // Inline during repo creation a project board is optional: log and carry on.
    logger.error(`Error creating project for repo ${payload.repoName}:`, { error });
    return null;
  }
};

/** As createProjectForRepo, but a failure throws, so the task can fail and retry. */
const copyProjectForRepo = async (payload: CreateProjectForRepoTaskPayload) => {
  const { classroom, repository, repoName, repoId, team } = payload;

  // Idempotency guard: copyProjectFromTemplate is not idempotent — a re-run would create
  // a second GitHub Project and overwrite the first id below, orphaning it. Skip if this
  // repo already has a project.
  const existingRepo = await ClassmojiService.gitRepo.find({ id: repoId });
  if (existingRepo?.project_id) {
    logger.info(`Repo ${repoName} already has a project; skipping project copy`, {
      projectId: existingRepo.project_id,
      projectNumber: existingRepo.project_number ?? null,
    });
    return {
      id: existingRepo.project_id,
      number: existingRepo.project_number ?? 0,
      url: '',
    };
  }

  const gitProvider = getGitProvider(classroom.git_organization);
  const org = classroom.git_organization.login;

  if (!org || !repository.project_template_id) {
    throw new Error(`Missing project configuration for ${repoName}`);
  }

  const orgNodeId = await gitProvider.getOrganizationNodeId(org);
  const projectTitle = repoName;
  const project = await gitProvider.copyProjectFromTemplate(
    repository.project_template_id,
    orgNodeId,
    projectTitle
  );

  logger.info(`Created project "${projectTitle}" for repo ${repoName}`, {
    projectNumber: project.number,
    projectUrl: project.url,
  });

  await ClassmojiService.gitRepo.update(repoId, {
    project_id: project.id,
    project_number: project.number,
  });

  const repo = await gitProvider.getRepository(org, repoName);
  if (!repo.node_id) {
    throw new Error(`GitRepo ${repoName} is missing a node_id`);
  }

  await gitProvider.linkRepoToProject(project.id, repo.node_id);

  if (team?.slug) {
    // As with the repo, only the team's own Github team.
    const own = await ClassmojiService.teamAdmin.checkProviderTeam(
      gitProvider,
      classroom.git_organization,
      team
    );
    if (own.state === 'own') {
      await gitProvider.addTeamToProject(project.id, org, own.slug, 'WRITER');
    } else {
      logger.warn('The team has no Github team of its own; not added to the project', {
        repoName,
        teamSlug: team.slug,
      });
    }
  }

  const assistantsTeam = await ensureClassroomTeam(gitProvider, org, classroom, 'ASSISTANT');
  await gitProvider.addTeamToProject(project.id, org, assistantsTeam.slug, 'WRITER');

  return project;
};

export const createProjectForRepoTask = task({
  id: 'gh-create_project_for_repo',
  queue: {
    concurrencyLimit: 4,
  },
  // Throws, unlike the inline call, so a failed board shows as a failed run.
  // Safe to repeat: a repo that already has a project is skipped.
  ...retryOnGitBlip,
  run: copyProjectForRepo,
});

/**
 * Create projects for all repos in a repository that don't have one (backfill)
 */
export const createProjectsForModuleTask = task({
  id: 'gh-create_projects_for_repository',
  queue: {
    concurrencyLimit: 1,
  },
  // Safe to repeat: only repos without a project are picked.
  ...retryOnGitBlip,
  run: async (payload: CreateProjectsForModuleTaskPayload, { ctx }: RepositoryTaskContext) => {
    const { repositoryId, classroomSlug } = payload;

    const repository = await ClassmojiService.repository.findById(repositoryId);
    const classroom = await ClassmojiService.classroom.findBySlug(classroomSlug);
    // A repo still being set up gets its board from its own create run.
    const repos: Array<{
      id: string;
      name: string;
      project_id?: string | null;
      team?: TeamRecord | null;
    }> = await ClassmojiService.gitRepo.findByRepository(classroomSlug, repositoryId, {
      setUpOnly: true,
    });

    if (!repository || !classroom) {
      throw new Error(
        `Unable to load repository or classroom for ${classroomSlug}/${repositoryId}`
      );
    }

    const reposWithoutProjects = repos.filter(repo => !repo.project_id);

    if (reposWithoutProjects.length === 0) {
      logger.info('All repos already have projects');
      return { created: 0, total: repos.length };
    }

    logger.info(`Creating projects for ${reposWithoutProjects.length} repos`);

    const taskClassroom = toTaskClassroom(classroom);
    const payloads = reposWithoutProjects.map(repo => ({
      payload: {
        classroom: taskClassroom,
        repository,
        repoName: repo.name,
        repoId: repo.id,
        team: repo.team,
      },
      options: { tags: ctx.run.tags, concurrencyKey: classroomSlug },
    }));

    await createProjectForRepoTask.batchTriggerAndWait(payloads);

    return {
      created: reposWithoutProjects.length,
      total: repos.length,
    };
  },
});
