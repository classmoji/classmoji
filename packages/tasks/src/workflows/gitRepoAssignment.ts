import { task, tasks, schedules, logger } from '@trigger.dev/sdk';
import getPrisma from '@classmoji/database';
import {
  ClassmojiService,
  HelperService,
  getGitProvider,
  type GitLabProvider,
} from '@classmoji/services';
import type { IssueSubmissionEvent, MoveGraderSlotPayload } from '@classmoji/services';
import { parseAuditActor } from '@classmoji/services/audit';
import {
  GITLAB_PROJECTS_SUBGROUP,
  gitTerms,
  repoNamespace,
  scopeGitlabId,
  titleToIdentifier,
} from '@classmoji/utils';
import { createRepositoriesTask } from './gitRepo.ts';
import { ensureGitInstallation, GitAppNotInstalledError } from '../helpers/gitInstallation.ts';
import { retryOnDatabaseBlip, withDatabaseRetry } from '../helpers/databaseRetry.ts';
import { retryOnGitBlip } from '../helpers/gitRetry.ts';
import { publishAssignment } from '../helpers/publishAssignment.ts';
import { ReleaseAudit } from '../helpers/systemAudit.ts';
import { nanoid } from 'nanoid';
import dayjs from 'dayjs';

type GitOrganizationLike = Parameters<typeof getGitProvider>[0] & { login: string | null };
type StrictGitOrganizationLike = Parameters<typeof getGitProvider>[0] & { login: string };
type RepositoryType = 'INDIVIDUAL' | 'GROUP';

interface GitRepoAssignmentTaskContext {
  ctx: {
    run: {
      tags?: string[];
    };
  };
}

type SubmissionMode = 'ISSUE' | 'REPO';

interface IssueAssignmentRecord {
  id: string;
  title: string;
  body?: string | null;
  description?: string | null;
  /** ISSUE opens a GitHub issue per student repo; REPO opens nothing (a push submits). */
  submission_mode?: SubmissionMode | null;
}

interface StudentRepositoryRecord {
  id: string;
  project_id?: string | null;
}

export interface CreateGithubRepositoryAssignmentTaskPayload {
  repoName: string;
  assignment: IssueAssignmentRecord;
  studentRepo: StudentRepositoryRecord;
  organization?: GitOrganizationLike;
  classroom?: {
    git_organization: GitOrganizationLike;
  };
}

/**
 * The source of the system row of a submission time `addAssignmentToRepo`
 * sets from the repo's history: the calling task's id (its runs carry no
 * person to record it for).
 */
export interface AddAssignmentAudit {
  source: string;
}

interface CreateDatabaseRepositoryAssignmentTaskPayload {
  assignment: IssueAssignmentRecord;
  studentRepo: StudentRepositoryRecord;
  /** The classroom's git provider. Absent on older payloads, which were all Github. */
  provider?: 'GITHUB' | 'GITLAB';
  /** The GitHub issue, in ISSUE mode. Absent for a REPO-mode submission row. */
  issueNumber?: number;
  id?: string;
}

interface GitRepoAssignmentGraderTaskPayload {
  repoName: string;
  gitOrganization: StrictGitOrganizationLike;
  /** Null for a REPO-mode submission: there is no issue to assign on GitHub. */
  githubIssueNumber: number | null;
  graderLogin: string;
  graderId: string;
  gitRepoAssignmentId: string;
}

interface UpdateRepositoryAssignmentPayload {
  gitRepoAssignmentId: string;
  status?: string;
  closed_at?: string | Date | null;
}

interface UpdateRepositoryAssignmentTaskPayload {
  payload: UpdateRepositoryAssignmentPayload;
  /**
   * Set by the issue webhooks' tasks: the change is theirs, with no person in
   * Classmoji acting, so this run records it as a system row under `source`
   * when it changes the submission. A run without it records nothing.
   */
  audit?: {
    source: string;
    event: IssueSubmissionEvent;
    sender?: string | null;
  };
}

interface WebhookIssuePayload {
  id: number | string;
  closed_at?: string | Date | null;
}

interface GitRepoAssignmentWebhookTaskPayload {
  issue: WebhookIssuePayload;
  /** Whose issue id `issue.id` is. Github's webhook payload has none: GITHUB. */
  provider?: 'GITHUB' | 'GITLAB';
  /** Github's webhook payload: who acted on Github (only the login is read). */
  sender?: { login?: unknown } | null;
}

interface RepositoryPushTaskPayload {
  /** The student's git repo (GitRepo.id) that received the push. */
  gitRepoId: string;
  /**
   * When the Git server received the push (GitHub's `pushed_at`), else when
   * the webhook was delivered. Never the commit's own timestamp.
   */
  pushedAt: string | Date;
  /** GitLab: the pushed commit, to look up GitLab's server-side push time. */
  sha?: string;
  /** Github: the login of the push's sender, for the submission's system row. */
  sender?: string | null;
}

/**
 * GitLab's own record of when it received the push to `sha` (its payload has
 * no server time, and a redelivered webhook arrives late). Only ever moves the
 * time earlier than delivery; any failure keeps the delivery time.
 */
async function gitlabServerPushTime(
  gitRepoId: string,
  sha: string,
  delivered: Date
): Promise<Date> {
  try {
    const repo = await getPrisma().gitRepo.findUnique({
      where: { id: gitRepoId },
      select: {
        name: true,
        classroom: { select: { git_namespace: true, git_organization: true } },
      },
    });
    const namespace = repo?.classroom?.git_namespace ? repoNamespace(repo.classroom) : null;
    const org = repo?.classroom?.git_organization;
    if (!repo || !namespace || org?.provider !== 'GITLAB') return delivered;
    const provider = getGitProvider(org) as GitLabProvider;
    const serverTime = await provider.getPushTime(namespace, repo.name, sha);
    return serverTime && serverTime <= delivered ? serverTime : delivered;
  } catch (error: unknown) {
    logger.warn('Could not read the Gitlab push time; using delivery time', {
      gitRepoId,
      error: getErrorMessage(error),
    });
    return delivered;
  }
}

interface ClassroomRecord {
  id: string;
  slug: string;
  git_organization: GitOrganizationLike;
}

interface ScheduleTaskPayload {
  type: 'DECLARATIVE' | 'IMPERATIVE';
  timestamp: Date;
  timezone: string;
  scheduleId: string;
  upcoming: Date[];
  externalId?: string;
  lastTimestamp?: Date;
}

interface ReleaseModuleRecord {
  id: string;
  title: string;
  slug: string | null;
  type: RepositoryType;
  tag_id: string | null;
  is_published: boolean;
  classroom: ClassroomRecord;
}

interface ReleaseAssignmentRecord extends IssueAssignmentRecord {
  repository_id: string;
  repository: ReleaseModuleRecord;
}

interface StudentRecord {
  login: string | null;
}

interface TeamRecord {
  slug: string;
}

interface ExistingGitRepoRecord extends StudentRepositoryRecord {
  name: string;
  student_id?: string | null;
  team?: { slug: string } | null;
}

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const getErrorStatus = (error: unknown): number | undefined =>
  typeof error === 'object' && error !== null && 'status' in error
    ? typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : undefined
    : undefined;

const uniqueLogins = (logins: string[]): string[] => [
  ...new Set(logins.map(login => login.trim()).filter(Boolean)),
];

const repoNameForLogin = (repositorySlug: string, login: string): string =>
  `${repositorySlug}-${login}`;

/**
 * login -> the student repo's name, as `create_git_repos` named it. Github
 * repos use the login itself. GitLab projects use the student's GitLab
 * username, lowercased (`User.login` is the Github one when Github is
 * connected), so looking them up by login alone would never find them.
 * Team repos use the team slug on both.
 */
const repoNamerFor = async (
  classroom: ClassroomRecord,
  repositorySlug: string
): Promise<(login: string) => string> => {
  if (classroom.git_organization.provider !== 'GITLAB') {
    return login => repoNameForLogin(repositorySlug, login);
  }
  const students: Array<{ id: string; login: string | null }> =
    await ClassmojiService.classroomMembership.findUsersByRole(classroom.id, 'STUDENT');
  const usernames = await ClassmojiService.user.findProviderUsernames(
    students.map(student => student.id),
    'GITLAB'
  );
  const gitlabByLogin = new Map(
    students.filter(s => s.login).map(s => [s.login as string, usernames.get(s.id)])
  );
  return login => {
    const gitlabUsername = gitlabByLogin.get(login);
    // A team slug (or a student without GitLab) falls through; GitLab
    // project paths are lowercase either way.
    return (
      gitlabUsername
        ? `${repositorySlug}-${gitlabUsername}`
        : repoNameForLogin(repositorySlug, login)
    ).toLowerCase();
  };
};

/**
 * login (a student's, or a team slug) -> their existing repo for this
 * repository. Matched by owner first: a repo keeps the name it was made with,
 * and a student who renames on Github gets a new login, so matching by name
 * would miss their repo and make them a second one. The name is the fallback.
 */
const repoFinderFor = async (
  classroom: ClassroomRecord,
  repositorySlug: string,
  repos: ExistingGitRepoRecord[]
): Promise<(login: string) => ExistingGitRepoRecord | undefined> => {
  const students: Array<{ id: string; login: string | null }> =
    await ClassmojiService.classroomMembership.findUsersByRole(classroom.id, 'STUDENT');
  const studentIdByLogin = new Map(
    students.filter(s => s.login).map(s => [s.login as string, s.id])
  );
  const byStudent = new Map(repos.filter(r => r.student_id).map(r => [r.student_id, r]));
  const byTeam = new Map(repos.filter(r => r.team?.slug).map(r => [r.team?.slug, r]));
  const byName = new Map(repos.map(r => [r.name, r]));
  const nameFor = await repoNamerFor(classroom, repositorySlug);

  return login => {
    const studentId = studentIdByLogin.get(login);
    return (
      (studentId ? byStudent.get(studentId) : undefined) ??
      byTeam.get(login) ??
      byName.get(nameFor(login))
    );
  };
};

const ensureReposForLogins = async (
  classroom: ClassroomRecord,
  repository: ReleaseModuleRecord,
  repositorySlug: string,
  logins: string[],
  sessionId: string
): Promise<ExistingGitRepoRecord[]> => {
  const recipients = uniqueLogins(logins);
  if (recipients.length === 0) return [];

  const existingRepos = (await ClassmojiService.gitRepo.findByRepository(
    classroom.slug,
    repository.id
  )) as ExistingGitRepoRecord[];

  const findRepo = await repoFinderFor(classroom, repositorySlug, existingRepos);
  const missingLogins = recipients.filter(login => !findRepo(login));

  if (missingLogins.length > 0) {
    logger.info('Creating missing repos before assignment release', {
      classroomSlug: classroom.slug,
      repositoryId: repository.id,
      repositoryTitle: repository.title,
      missing: missingLogins.length,
      existing: existingRepos.length,
    });

    await createRepositoriesTask.triggerAndWait(
      {
        logins: missingLogins,
        assignmentTitle: repository.title,
        org: classroom.slug,
        sessionId,
      },
      { concurrencyKey: classroom.slug }
    );

    return (await ClassmojiService.gitRepo.findByRepository(
      classroom.slug,
      repository.id
    )) as ExistingGitRepoRecord[];
  }

  return existingRepos;
};

/**
 * Adds one assignment to one student repo: the issue in ISSUE mode, and the
 * submission row either way. Called directly by the repo-creation run, and by
 * the task below everywhere else (Sync, the daily release).
 */
export const addAssignmentToRepo = async (
  payload: CreateGithubRepositoryAssignmentTaskPayload,
  audit: AddAssignmentAudit
) => {
  const { repoName, assignment, studentRepo } = payload;
  const organization = payload.organization || payload.classroom?.git_organization;

  if (!organization?.login) {
    throw new Error(
      'Missing organization in payload - expected organization or classroom.git_organization'
    );
  }

  // Idempotency guard: skip if this repo already has this assignment. createIssue mints a
  // NEW GitHub issue every run, so a re-trigger (Sync, manual re-run, webhook redelivery)
  // would otherwise create duplicate issues + rows. Centralizing the guard here protects
  // every caller (gh-create_git_repo, daily_git_repo_assignments_release, and the
  // already-guarded release_git_repo_assignments_now).
  const existingAssignment = await ClassmojiService.gitRepoAssignment.findFirst({
    assignment_id: assignment.id,
    git_repo_id: studentRepo.id,
  });
  if (existingAssignment) {
    logger.info('Assignment issue already exists for this repo — skipping', {
      repoName,
      assignmentId: assignment.id,
      gitRepoId: studentRepo.id,
    });
    return;
  }

  // REPO mode: the repository itself is the assignment and a push is the
  // submission. Nothing is created on GitHub; the submission row is all
  // that is needed, and the push webhook fills in the rest.
  if (assignment.submission_mode === 'REPO') {
    // Without the row the assignment reads "not released" for this student,
    // so a failed write fails this run, never passes silently.
    const created = await createDatabaseRepositoryAssignment({
      assignment,
      studentRepo,
      provider: organization.provider as 'GITHUB' | 'GITLAB',
    });
    // The assignment was deleted meanwhile: nothing to stamp a push against.
    if (created === null) return;
    // The repo may already hold work: an assignment added to a repository
    // students have been pushing to for weeks. The webhook only sees pushes
    // from now on, so the latest commit stands in for the missed push.
    try {
      const row = await ClassmojiService.gitRepoAssignment.findFirst({
        assignment_id: assignment.id,
        git_repo_id: studentRepo.id,
      });
      if (row) await ClassmojiService.gitRepoAssignment.recordExistingPush(row.id, audit);
    } catch (error) {
      logger.warn(
        'Could not read the repo history for an existing push; the next push will count',
        {
          repoName,
          assignmentId: assignment.id,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }
    return;
  }

  const gitProvider = getGitProvider(organization);
  const provider = organization.provider as 'GITHUB' | 'GITLAB';

  // Where the student repo lives: the org on Github, the class subgroup's
  // `projects` on GitLab (the org row carries no classroom, so read it off
  // the repo).
  let owner = organization.login;
  if (provider === 'GITLAB') {
    const repoRow = await ClassmojiService.gitRepo.find({ id: studentRepo.id });
    const classroomRow = repoRow?.classroom_id
      ? await ClassmojiService.classroom.findById(repoRow.classroom_id)
      : null;
    if (!classroomRow?.git_namespace) {
      throw new Error(
        `No Gitlab class subgroup for repo ${repoName} (studentRepoId=${studentRepo.id})`
      );
    }
    owner = `${classroomRow.git_namespace}/${GITLAB_PROJECTS_SUBGROUP}`;

    // Projects created before issue mode existed on GitLab have a push-only
    // hook; make sure close/reopen events reach Classmoji too.
    const url = ClassmojiService.gitlabInstance.webhookUrl(organization.gitlab_instance_id);
    const secret = ClassmojiService.gitlabInstance.webhookSecret(organization.gitlab_instance_id);
    if (url && secret) {
      try {
        await (gitProvider as GitLabProvider).ensureProjectPushHook(owner, repoName, url, secret);
      } catch (error: unknown) {
        logger.warn('Could not update the Gitlab project webhook for issue events', {
          repoName,
          error: getErrorMessage(error),
        });
      }
    }
  }

  let issue: { id: string; number: number };

  try {
    const existingIssue = await gitProvider.findIssueByTitle(owner, repoName, assignment.title);

    // An issue with this title may already be another submission row's: two
    // assignments with the same title submitting through one repository, or
    // a stale duplicate repo row. Adopting it would hand this row an issue id
    // (its primary key) another row holds, so open a fresh issue instead.
    const claimedBy = existingIssue
      ? await ClassmojiService.gitRepoAssignment.findFirst({
          provider,
          provider_id: String(existingIssue.id),
        })
      : null;
    if (
      claimedBy &&
      claimedBy.git_repo_id === studentRepo.id &&
      claimedBy.assignment_id === assignment.id
    ) {
      // A concurrent run for this same pair got there first.
      logger.info('Assignment issue was recorded by a concurrent run — skipping', {
        repoName,
        assignmentId: assignment.id,
        gitRepoId: studentRepo.id,
      });
      return;
    }
    if (existingIssue && claimedBy) {
      logger.warn('Existing issue with this title belongs to another submission row', {
        repoName,
        assignmentId: assignment.id,
        studentRepoId: studentRepo.id,
        issueNumber: existingIssue.number,
        claimedByRowId: claimedBy.id,
        claimedByAssignmentId: claimedBy.assignment_id,
      });
    }

    if (existingIssue && !claimedBy) {
      logger.info('Found existing GitHub assignment issue; adopting it', {
        organization: organization.login,
        repoName,
        assignmentId: assignment.id,
        assignmentTitle: assignment.title,
        studentRepoId: studentRepo.id,
        issueNumber: existingIssue.number,
      });
      issue = existingIssue;
    } else {
      issue = await gitProvider.createIssue(owner, repoName, {
        title: assignment.title,
        body: assignment.body ?? undefined,
        description: assignment.description ?? undefined,
      });
    }
  } catch (error: unknown) {
    const status = getErrorStatus(error);
    const context = {
      status,
      organization: organization.login,
      repoName,
      assignmentId: assignment.id,
      assignmentTitle: assignment.title,
      studentRepoId: studentRepo.id,
    };

    logger.error('Failed to create GitHub assignment issue', {
      ...context,
      error: getErrorMessage(error),
    });

    if (status === 404) {
      throw new Error(
        `Could not create assignment issue in ${owner}/${repoName}: ${gitTerms(provider === 'GITLAB').repo} was not found or is not accessible to Classmoji. assignmentId=${assignment.id}, studentRepoId=${studentRepo.id}`
      );
    }

    throw new Error(
      `Could not create assignment issue in ${owner}/${repoName}: ${getErrorMessage(error)}. assignmentId=${assignment.id}, studentRepoId=${studentRepo.id}`
    );
  }

  const { number: issueNumber } = issue;
  // A self-managed GitLab's issue ids are stored instance-scoped, the same
  // form hook-station looks them up by.
  const id =
    provider === 'GITLAB' ? scopeGitlabId(organization.gitlab_instance_id, issue.id) : issue.id;

  if (studentRepo.project_id) {
    try {
      const issueNodeId = await gitProvider.getIssueNodeId(
        organization.login,
        repoName,
        issueNumber
      );
      await gitProvider.addIssueToProject(studentRepo.project_id, issueNodeId);
      logger.info(`Linked issue #${issueNumber} to project`, {
        repoName,
        projectId: studentRepo.project_id,
      });
    } catch (error: unknown) {
      logger.warn(`Failed to link issue #${issueNumber} to project: ${getErrorMessage(error)}`);
    }
  }

  // Without the row the issue exists but Classmoji never sees it submitted,
  // so a failed write fails this run rather than passing. A database blip is
  // retried here, as the row's own task (cf-create_git_repo_assignment) did.
  await withDatabaseRetry(() =>
    createDatabaseRepositoryAssignment({ ...payload, id, issueNumber, provider })
  );
};

/** The task's id, and the source of the submission rows it writes. */
const CREATE_ASSIGNMENT_SOURCE = 'gh-create_git_repo_assignment';

export const createGithubRepositoryAssignmentTask = task({
  id: CREATE_ASSIGNMENT_SOURCE,
  queue: {
    concurrencyLimit: 4,
  },
  // A lost attempt left the student without the assignment. Safe to repeat:
  // an existing row is skipped and an issue a failed attempt left is adopted.
  ...retryOnGitBlip,
  run: (payload: CreateGithubRepositoryAssignmentTaskPayload) =>
    addAssignmentToRepo(payload, { source: CREATE_ASSIGNMENT_SOURCE }),
});

/** The submission row for one assignment in one student repo. */
export const createDatabaseRepositoryAssignment = async (
  payload: CreateDatabaseRepositoryAssignmentTaskPayload
) => {
  const { assignment, studentRepo, issueNumber, id, provider } = payload;

  // ISSUE mode: the row id and provider_id are the GitHub issue id. REPO
  // mode: no issue; the row gets a generated id and null provider fields.
  const data = {
    ...(id ? { id, provider_id: String(id) } : {}),
    assignment_id: assignment.id,
    git_repo_id: studentRepo.id,
    provider: provider ?? 'GITHUB',
    provider_issue_number: issueNumber ?? null,
  };

  try {
    return await ClassmojiService.gitRepoAssignment.create(data);
  } catch (error: unknown) {
    // A foreign-key refusal on the assignment means it was deleted while this
    // run was queued (a teacher deleting it right after publishing, to redo
    // it). The repo and the student's access are done; there is nothing left
    // to record against, so end cleanly rather than fail.
    if (isAssignmentGone(error)) {
      logger.warn('Assignment deleted before its submission row was written; skipping', {
        assignmentId: assignment.id,
        gitRepoId: studentRepo.id,
      });
      return null;
    }
    throw error;
  }
};

/** Prisma's foreign-key refusal (P2003) on the submission row's assignment. */
const isAssignmentGone = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; meta?: { field_name?: unknown }; message?: unknown };
  if (e.code !== 'P2003') return false;
  const where = `${typeof e.meta?.field_name === 'string' ? e.meta.field_name : ''} ${
    typeof e.message === 'string' ? e.message : ''
  }`;
  return where.includes('assignment_id');
};

export const createDatabaseRepositoryAssignmentTask = task({
  id: 'cf-create_git_repo_assignment',
  ...retryOnDatabaseBlip,
  run: createDatabaseRepositoryAssignment,
});

export const addGraderToRepositoryAssignmentTask = task({
  id: 'add_grader_to_git_repo_assignment',
  // Safe to repeat: assigning on Github is a no-op the second time, and a
  // duplicate grader row (P2002) is not a blip, so it stops there.
  ...retryOnGitBlip,
  run: async (payload: GitRepoAssignmentGraderTaskPayload) => {
    return HelperService.addGraderToGitRepoAssignment(payload);
  },
});

export const removeGraderFromRepositoryAssignmentTask = task({
  id: 'remove_grader_from_git_repo_assignment',
  // No caller today; grader moves go through move_grader_slot.
  retry: { maxAttempts: 1 },
  run: async (payload: GitRepoAssignmentGraderTaskPayload) => {
    return HelperService.removeGraderFromGitRepoAssignment(payload);
  },
});

/**
 * Move one ungraded slot off a departing grader (staff removal with more slots
 * than UNGRADED_INLINE_LIMIT in packages/services/src/helper). Ids only: the classroom's git
 * organization, the repo, the issue and both logins are read from stored rows
 * by the classroom-scoped helpers, and the new grader is re-checked against the
 * pool when the run executes; the payload's `actor` (the owner removing the
 * grader: ids, role and tool) is who the grader rows are recorded for.
 * Add-then-remove inside one run. The project
 * default is a single attempt, so this task sets its own retry: a provider
 * error throws and the run is retried up to MOVE_GRADER_SLOT_RETRY.maxAttempts
 * times with exponential backoff — safe because a repeated add reports
 * already_assigned and a repeated removal reports already_removed.
 */
const MOVE_GRADER_SLOT_RETRY = {
  maxAttempts: 3,
  factor: 2,
  minTimeoutInMs: 2_000,
  maxTimeoutInMs: 30_000,
  randomize: true,
};

export const moveGraderSlotTask = task({
  id: 'move_grader_slot',
  retry: MOVE_GRADER_SLOT_RETRY,
  run: async (payload: MoveGraderSlotPayload) => {
    // The grader rows are recorded for the person whose action queued the
    // move (an owner removing a grader), when the payload names one; a run
    // queued without one (before it existed) records nothing. The actor is
    // read field by field, never spread from the stored payload.
    const actor = parseAuditActor(payload?.actor);
    const result = await HelperService.moveGraderSlot({ ...payload, actor });
    if (result.status !== 'moved' && result.status !== 'unassigned') {
      // Ids and counts only: never the actor.
      logger.info('move_grader_slot finished without a move', {
        classroomId: payload.classroomId,
        gitRepoAssignmentId: payload.gitRepoAssignmentId,
        fromGraderId: payload.fromGraderId,
        toGraderId: payload.toGraderId,
        fallbackToUnassign: payload.fallbackToUnassign,
        status: result.status,
        audit: { written: result.audit.written, missed: result.audit.missed },
      });
    }
    return result;
  },
});

export const updateRepositoryAssignmentTask = task({
  id: 'update_git_repo_assignment',
  ...retryOnDatabaseBlip,
  run: async ({ payload, audit }: UpdateRepositoryAssignmentTaskPayload) => {
    const { gitRepoAssignmentId, ...updates } = payload;
    // An issue webhook's change: the same update, under a lock on the row,
    // recorded once it has committed when it changed the submission's state
    // (a redelivery, or a retry after it landed, records nothing).
    if (audit) {
      return ClassmojiService.gitRepoAssignment.recordIssueSubmissionState(
        gitRepoAssignmentId,
        updates,
        { source: audit.source, event: audit.event, sender: audit.sender }
      );
    }
    return ClassmojiService.gitRepoAssignment.update(gitRepoAssignmentId, updates);
  },
});

/** The issue webhooks' task ids, and the sources of the rows their changes get. */
const ISSUE_CLOSED_SOURCE = 'webhook-git_repo_assignment_closed_handler';
const ISSUE_REOPENED_SOURCE = 'webhook-git_repo_assignment_reopened_handler';
const ISSUE_DELETED_SOURCE = 'webhook-git_repo_assignment_deleted_handler';
const PUSH_SOURCE = 'webhook-git_repo_push_handler';

/** The Github sender's login of a webhook payload, when it carries one. */
const senderLogin = (payload: { sender?: { login?: unknown } | null }): string | null =>
  typeof payload.sender?.login === 'string' ? payload.sender.login : null;

export const repositoryAssignmentClosedHandlerTask = task({
  id: ISSUE_CLOSED_SOURCE,
  ...retryOnDatabaseBlip,
  run: async (payload: GitRepoAssignmentWebhookTaskPayload) => {
    const { issue } = payload;
    const repoAssignment = await ClassmojiService.gitRepoAssignment.findByProviderId(
      payload.provider ?? 'GITHUB',
      String(issue.id)
    );

    if (!repoAssignment?.assignment) {
      logger.info('GitRepo assignment not found in database', { issue });
      return;
    }

    return updateRepositoryAssignmentTask.trigger({
      payload: {
        gitRepoAssignmentId: repoAssignment.id,
        status: 'CLOSED',
        closed_at: issue.closed_at,
      },
      audit: { source: ISSUE_CLOSED_SOURCE, event: 'issue_closed', sender: senderLogin(payload) },
    });
  },
});

export const repositoryAssignmentReopenedHandlerTask = task({
  id: ISSUE_REOPENED_SOURCE,
  ...retryOnDatabaseBlip,
  run: async (payload: GitRepoAssignmentWebhookTaskPayload) => {
    const { issue } = payload;
    // Resolves through the issue id, so a REPO-mode row (no issue) can never
    // be reopened this way.
    const repoAssignment = await ClassmojiService.gitRepoAssignment.findByProviderId(
      payload.provider ?? 'GITHUB',
      String(issue.id)
    );

    if (!repoAssignment?.assignment) {
      logger.info('GitRepo assignment not found in database', { issue });
      return;
    }

    return updateRepositoryAssignmentTask.trigger({
      payload: { gitRepoAssignmentId: repoAssignment.id, status: 'OPEN', closed_at: null },
      audit: {
        source: ISSUE_REOPENED_SOURCE,
        event: 'issue_reopened',
        sender: senderLogin(payload),
      },
    });
  },
});

/**
 * A push to a student repo's default branch is the submission for every
 * published REPO-mode assignment that submits through it. As in GitHub
 * Classroom, the last push before the deadline (plus bought extension hours)
 * is the submission; later pushes do not count, graded rows are frozen, and a
 * late-delivered older webhook never moves the time backwards.
 *
 * Retried on a database blip (a lost push is a lost submission). Safe to
 * repeat: both writes only move times forward, so a second run with the same
 * `pushedAt` changes nothing, and an extra analytics refresh is harmless.
 */
export const repositoryPushHandlerTask = task({
  id: PUSH_SOURCE,
  ...retryOnDatabaseBlip,
  run: async (payload: RepositoryPushTaskPayload) => {
    const delivered = new Date(payload.pushedAt);
    const pushedAt = payload.sha
      ? await gitlabServerPushTime(payload.gitRepoId, payload.sha, delivered)
      : delivered;
    // The repo's own "last push", whatever it does to submissions below.
    await ClassmojiService.gitRepo.recordPushTime(payload.gitRepoId, pushedAt);
    // The service records each submission whose time this push first set (a
    // system row each), straight after its write; a push that only moves an
    // existing submission's time, or changes none, records nothing.
    const touched = await ClassmojiService.gitRepoAssignment.recordPush(
      payload.gitRepoId,
      pushedAt,
      { source: PUSH_SOURCE, sender: payload.sender ?? null }
    );
    logger.info('Recorded push as submission', {
      gitRepoId: payload.gitRepoId,
      pushedAt: pushedAt.toISOString(),
      touched: touched.map(t => t.id),
    });

    // Keep the commit stats fresh for EVERY row on this repo, not only the
    // ones the push counted as a submission: a graded row is frozen above,
    // and an issue-mode row never submits by push, but both still show the
    // repo's commit count and should see the new commits.
    //
    // One run for the whole repo, not one per row. The commits, contributors,
    // languages and PRs a snapshot holds are facts about the repo and identical
    // across its rows, so fanning out per row re-read the same four GitHub
    // endpoints once per row to write N identical snapshots.
    //
    // Debounced per repo: students push in bursts, and each push used to start
    // its own run. Every push inside the window moves the one pending run back,
    // so a burst costs a single read once it settles; `maxDelay` keeps a steady
    // stream of pushes from holding it off for good.
    await tasks.trigger(
      'refresh-repo-analytics-repo',
      { gitRepoId: payload.gitRepoId },
      {
        concurrencyKey: payload.gitRepoId,
        debounce: { key: payload.gitRepoId, delay: '1m', maxDelay: '30m' },
      }
    );
    return { touched: touched.length };
  },
});

export const repositoryAssignmentDeletedHandlerTask = task({
  id: ISSUE_DELETED_SOURCE,
  ...retryOnDatabaseBlip,
  run: async (payload: GitRepoAssignmentWebhookTaskPayload) => {
    const { issue } = payload;
    const repoAssignment = await ClassmojiService.gitRepoAssignment.findByProviderId(
      'GITHUB',
      String(issue.id)
    );

    if (repoAssignment?.assignment) {
      // Deleted under a lock on the row, and recorded once the delete has
      // committed: one system row in the submission's classroom, with the
      // grades it took along (codes and grader ids, bounded) and counts of its
      // other rows. A redelivery finds no row and records nothing.
      return ClassmojiService.gitRepoAssignment.deleteForDeletedIssue(repoAssignment.id, {
        source: ISSUE_DELETED_SOURCE,
        sender: senderLogin(payload),
      });
    }
  },
});

// The one hourly run a day that logs a missing Github App as an error (04:01
// UTC, the hour the job ran when it was nightly).
const MISSING_INSTALLATION_REPORT_HOUR_UTC = 4;

/** The release job's id, and the source of its system rows. */
const RELEASE_SOURCE = 'daily_git_repo_assignments_release';

/**
 * `items` with each classroom's items next to each other: the classrooms in
 * the order they first appear, each one's items in their own order.
 */
const groupedByClassroom = <T>(items: T[], classroomOf: (item: T) => string): T[] => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = classroomOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()].flat();
};

/**
 * Whether a `create_git_repos` run reported that it created and published
 * nothing (no student or team it could make a repo for). Its other answers
 * (no output: repos made and the repository published; `deferred`: the
 * repository published, its repos waiting) did something.
 */
const createdNothing = (output: unknown): boolean =>
  typeof output === 'object' &&
  output !== null &&
  (output as { created?: unknown }).created === 0 &&
  (output as { deferred?: unknown }).deferred !== true;

export const dailyRepositoryAssignmentsReleaseTask = schedules.task({
  id: RELEASE_SOURCE,
  // Runs again on its schedule, and that next run is the retry.
  retry: { maxAttempts: 1 },
  // One run at a time: a release that outlasts the hour (a large class) is
  // not joined by the next run releasing the same drafts.
  queue: { concurrencyLimit: 1 },
  // Every hour, releasing only what is due by now, so an assignment opens
  // within the hour of the time its instructor chose (it used to be once a
  // night, taking everything due by the end of that UTC day: hours early).
  // The id keeps its "daily" name: renaming it would register a new schedule.
  cron: '1 * * * *',
  run: async (payload: ScheduleTaskPayload, { ctx }: GitRepoAssignmentTaskContext) => {
    // What this run released, per classroom: a classroom's system row is
    // written as soon as its work in each phase below is done, and the
    // `finally` writes the row of a classroom an error interrupted (the next
    // scheduled run, its retry, finds those drafts already published).
    const release = new ReleaseAudit();
    try {
      // One clock for the whole run: the drafts query, the published query and
      // the helper's release check all read it.
      const now = new Date();
      // The scheduled hour, not the clock: a run that starts late still counts
      // as the hour it was scheduled for.
      const scheduledAt = payload?.timestamp ? new Date(payload.timestamp) : now;
      const reportMissingInstallation =
        scheduledAt.getUTCHours() === MISSING_INSTALLATION_REPORT_HOUR_UTC;
      const assignmentsToRelease = (await ClassmojiService.assignment.findReadyForRelease(
        now
      )) as ReleaseAssignmentRecord[];

      logger.debug('Assignments to release', { assignmentsToRelease });

      // No early return: the published assignments below are released on nights
      // with no drafts too.
      if (assignmentsToRelease.length === 0) {
        logger.info('No assignments to release');
      } else {
        logger.info('Found assignments to release', { count: assignmentsToRelease.length });
      }

      // One installation check per Github org per run. Without it an org whose
      // app was uninstalled spawned one failing create_git_repos run per
      // unreleased repository, every night, all with the same error.
      const installationChecks = new Map<string, Promise<GitOrganizationLike | null>>();
      const checkInstallation = (
        classroom: ClassroomRecord
      ): Promise<GitOrganizationLike | null> => {
        const gitOrg = classroom.git_organization;
        const key = (gitOrg as { id?: string }).id ?? gitOrg.login ?? classroom.id;
        let check = installationChecks.get(key);
        if (!check) {
          check = ensureGitInstallation(gitOrg, { source: RELEASE_SOURCE }).catch(
            (error: unknown) => {
              const message = getErrorMessage(error);
              if (error instanceof GitAppNotInstalledError) {
                // An uninstalled app stays uninstalled for weeks. As an error on
                // every hourly run that was 24 identical errors a day per org, so
                // it is an error once a day and an info line the other 23 runs.
                const detail = {
                  org: gitOrg.login,
                  classroomSlug: classroom.slug,
                  status: error.status,
                  message,
                };
                if (reportMissingInstallation) {
                  logger.error('Skipping assignment release: Github App not installed', detail);
                } else {
                  logger.info('Skipping assignment release: Github App not installed', detail);
                }
              } else {
                logger.warn('Skipping assignment release: installation check failed', {
                  org: gitOrg.login,
                  classroomSlug: classroom.slug,
                  message,
                });
              }
              return null;
            }
          );
          installationChecks.set(key, check);
        }
        return check;
      };

      const moduleGroups: Record<string, ReleaseAssignmentRecord[]> = {};
      for (const assignment of assignmentsToRelease) {
        if (!moduleGroups[assignment.repository_id]) {
          moduleGroups[assignment.repository_id] = [];
        }
        moduleGroups[assignment.repository_id].push(assignment);
      }

      // What went wrong, collected across every repository: one repository's
      // failure no longer stops the release for the repositories after it, and
      // the run still ends failed so the failure is seen.
      const failures: string[] = [];

      // Each classroom's repositories one after another (in the order the
      // classrooms first appear), so its drafts row is written once its last
      // repository is done and a run cut short loses only the classroom in
      // progress.
      const repositoryIds = groupedByClassroom(
        Object.keys(moduleGroups),
        repositoryId => moduleGroups[repositoryId][0].repository.classroom.id
      );
      const lastRepositoryOf = new Map<string, string>();
      for (const repositoryId of repositoryIds) {
        lastRepositoryOf.set(moduleGroups[repositoryId][0].repository.classroom.id, repositoryId);
      }

      for (const repositoryId of repositoryIds) {
        const moduleAssignments = moduleGroups[repositoryId];
        const repository = moduleAssignments[0].repository;
        const classroom = repository.classroom;
        try {
          const gitOrg = await checkInstallation(classroom);
          if (!gitOrg) continue;

          let logins: string[] = [];

          if (repository.type === 'INDIVIDUAL') {
            const students: StudentRecord[] =
              await ClassmojiService.classroomMembership.findUsersByRole(classroom.id, 'STUDENT');

            logins = students
              .map((user: StudentRecord) => user.login || '')
              .filter(login => login !== '');
          } else if (repository.tag_id) {
            const teams: TeamRecord[] = await ClassmojiService.organizationTag.findTeamsByTag(
              repository.tag_id
            );
            logins = teams.map((team: TeamRecord) => team.slug);
          }

          if (!repository.is_published) {
            logger.info('Publishing Repository', {
              title: repository.title,
              org: classroom.slug,
            });

            const recipients = uniqueLogins(logins);

            if (recipients.length > 0) {
              const result = await createRepositoriesTask.triggerAndWait({
                logins: recipients,
                assignmentTitle: repository.title,
                org: classroom.slug,
                sessionId: nanoid(),
              });
              if (result && !result.ok) {
                failures.push(`${classroom.slug}/${repository.title}: repository creation failed`);
                release.failed(classroom.id);
              } else if (!createdNothing(result?.output)) {
                // A repository's first release publishes its due drafts
                // inside the creation runs: read which of them are published
                // now that those runs have finished, for the row (a read
                // only, which never fails the run: without it the row lists
                // the repository alone).
                const published = await getPrisma()
                  .assignment.findMany({
                    where: {
                      id: { in: moduleAssignments.map(assignment => assignment.id) },
                      is_published: true,
                    },
                    select: { id: true },
                  })
                  .catch((error: unknown) => {
                    logger.warn('Could not read the drafts a repository release published', {
                      classroomSlug: classroom.slug,
                      repositoryId: repository.id,
                      message: getErrorMessage(error),
                    });
                    return [];
                  });
                release.repository(
                  classroom.id,
                  repository.id,
                  published.map(assignment => assignment.id)
                );
              }
            }
            continue;
          }

          const repositorySlug = repository.slug || titleToIdentifier(repository.title);
          const recipients = uniqueLogins(logins);
          const repos = await ensureReposForLogins(
            classroom,
            repository,
            repositorySlug,
            recipients,
            nanoid()
          );
          const findRepo = await repoFinderFor(classroom, repositorySlug, repos);

          for await (const assignment of moduleAssignments) {
            logger.info('Processing assignment', { title: assignment.title });

            // A student whose repository could not be made is skipped, not
            // allowed to stop the release for the rest of the class.
            const missing: string[] = [];
            const payloads = recipients.flatMap(login => {
              const studentRepo = findRepo(login);
              if (!studentRepo) {
                missing.push(login);
                return [];
              }
              return [
                {
                  payload: {
                    assignment,
                    organization: gitOrg,
                    repoName: studentRepo.name,
                    studentRepo,
                  },
                  options: { tags: ctx.run.tags },
                },
              ];
            });

            let failedRuns = 0;
            if (payloads.length > 0) {
              const result =
                await createGithubRepositoryAssignmentTask.batchTriggerAndWait(payloads);
              failedRuns = (result?.runs ?? []).filter(run => !run.ok).length;
            }

            // Published even when some students failed: holding it back would
            // hide the assignment from the whole class. Those students are
            // reported below and fixed with Sync. Recorded as released only
            // when this write is the one that published it (read under the
            // row's lock): a draft an owner published meanwhile is theirs.
            const { previous } = await ClassmojiService.assignment.updateWithPrevious(
              assignment.id,
              { is_published: true }
            );
            release.issueRuns(classroom.id, payloads.length);
            if (previous && !previous.is_published) release.released(classroom.id, assignment.id);

            if (missing.length > 0 || failedRuns > 0) {
              logger.error('Assignment released with students missing it', {
                classroomSlug: classroom.slug,
                assignmentId: assignment.id,
                title: assignment.title,
                noRepository: missing,
                failedIssueRuns: failedRuns,
              });
              failures.push(
                `${classroom.slug}/${assignment.title}: ${missing.length} without a repository, ` +
                  `${failedRuns} failed`
              );
              release.failed(classroom.id);
            }
          }
        } catch (error: unknown) {
          logger.error('Assignment release failed for a repository', {
            classroomSlug: classroom.slug,
            repositoryId,
            title: repository.title,
            message: getErrorMessage(error),
          });
          failures.push(`${classroom.slug}/${repository.title}: ${getErrorMessage(error)}`);
          release.failed(classroom.id);
        } finally {
          if (lastRepositoryOf.get(classroom.id) === repositoryId) {
            await release.flush(RELEASE_SOURCE, classroom.id);
          }
        }
      }

      // Assignments published ahead of a future release date (#385): the drafts
      // query above never sees them, so when their date comes they go into the
      // student repos that already exist here, the way publishing one that is
      // already released does, on the same clock as the drafts path (this
      // run's `now`). Only the last 72 hours: a published row never drops out of
      // a query on its own, and the window covers missed runs with room to
      // spare. A row is checked again every hour of that window; the helper
      // queues nothing once every repo has it.
      // Rows the drafts path just released are left to it, so a student whose run
      // failed above is not sent a second run in this one.
      const releasedAbove = new Set(assignmentsToRelease.map(assignment => assignment.id));
      const publishedToOpen = (
        (await ClassmojiService.assignment.findPublishedReleasedSince(
          dayjs(now).subtract(72, 'hour').toDate(),
          now
        )) as ReleaseAssignmentRecord[]
      ).filter(assignment => !releasedAbove.has(assignment.id));

      if (publishedToOpen.length > 0) {
        logger.info('Found published assignments to open in existing repos', {
          count: publishedToOpen.length,
        });

        // Imported here, not at the top: the helper imports this file for the
        // task it queues, and nothing else in this file needs it.
        const { openAssignmentInExistingRepos } =
          await import('../helpers/openAssignmentInRepos.ts');

        let opened = 0;
        let queuedRuns = 0;
        let skippedNoInstallation = 0;
        const skipped: Record<string, number> = {};
        // Each classroom's assignments together, as above: its row is
        // written once its last one is done.
        const toOpen = groupedByClassroom(
          publishedToOpen,
          assignment => assignment.repository.classroom.id
        );
        const lastToOpenOf = new Map(
          toOpen.map(assignment => [assignment.repository.classroom.id, assignment.id])
        );

        for (const assignment of toOpen) {
          const classroom = assignment.repository.classroom;
          try {
            const gitOrg = await checkInstallation(classroom);
            if (!gitOrg) {
              skippedNoInstallation++;
              continue;
            }

            const result = await openAssignmentInExistingRepos({
              classroomId: classroom.id,
              assignmentId: assignment.id,
              now,
            });
            if (result.reason) {
              skipped[result.reason] = (skipped[result.reason] ?? 0) + 1;
            } else {
              opened++;
              queuedRuns += result.queued;
              if (result.queued > 0) {
                release.queuedToOpen(classroom.id, assignment.id, result.queued);
              }
              logger.info('Opened published assignment in existing repos', {
                classroomSlug: classroom.slug,
                assignmentId: assignment.id,
                title: assignment.title,
                queued: result.queued,
              });
            }
          } catch (error: unknown) {
            logger.error('Opening a published assignment in existing repos failed', {
              classroomSlug: classroom.slug,
              assignmentId: assignment.id,
              title: assignment.title,
              message: getErrorMessage(error),
            });
            failures.push(`${classroom.slug}/${assignment.title}: ${getErrorMessage(error)}`);
            release.failed(classroom.id);
          } finally {
            if (lastToOpenOf.get(classroom.id) === assignment.id) {
              await release.flush(RELEASE_SOURCE, classroom.id);
            }
          }
        }

        logger.info('Published assignments checked', {
          checked: publishedToOpen.length,
          opened,
          queuedRuns,
          skippedNoInstallation,
          skipped,
        });
      }

      if (failures.length > 0) {
        throw new Error(
          `Assignment release finished with ${failures.length} failure(s): ${failures.join('; ')}`
        );
      }
    } finally {
      // Only a classroom an error interrupted is still unwritten here.
      await release.record(RELEASE_SOURCE);
    }
  },
});

interface ReleaseAssignmentsNowPayload {
  repositoryId: string;
  // When omitted, every not-yet-released assignment in the repository is released.
  assignmentIds?: string[];
}

/**
 * Release a repository's assignment(s) on demand — the same work the daily
 * release cron does, but immediately and scoped to one repository. Ensures the
 * student/team repos exist (creating them from the template if needed), then
 * creates the assignment issue on each repo and marks each assignment released.
 * The caller is expected to have already set release_at on the target
 * assignments so the student-facing release gate (is_published AND release_at)
 * is satisfied.
 */
export const releaseAssignmentsNowTask = task({
  id: 'release_git_repo_assignments_now',
  // No caller today; the daily release covers it.
  retry: { maxAttempts: 1 },
  run: async (payload: ReleaseAssignmentsNowPayload, { ctx }: GitRepoAssignmentTaskContext) => {
    const assignments = (await ClassmojiService.assignment.findForReleaseByRepository(
      payload.repositoryId,
      payload.assignmentIds
    )) as ReleaseAssignmentRecord[];

    if (assignments.length === 0) {
      logger.info('No assignments to release now', { repositoryId: payload.repositoryId });
      return;
    }

    const repository = assignments[0].repository;
    const classroom = repository.classroom;
    const gitOrg = classroom.git_organization;

    let logins: string[] = [];
    if (repository.type === 'INDIVIDUAL') {
      const students: StudentRecord[] = await ClassmojiService.classroomMembership.findUsersByRole(
        classroom.id,
        'STUDENT'
      );
      logins = students.map(user => user.login || '').filter(login => login !== '');
    } else if (repository.tag_id) {
      const teams: TeamRecord[] = await ClassmojiService.organizationTag.findTeamsByTag(
        repository.tag_id
      );
      logins = teams.map(team => team.slug);
    }

    const recipients = uniqueLogins(logins);

    // An empty roster is a valid pre-term state — the instructor is staging the
    // course before anyone enrols. Releasing still has to mark the assignments
    // published, because that flag is what makes them visible to whoever joins
    // later; only the per-student fanout is skipped. Returning here instead left
    // the assignment stuck in draft while the UI reported success. Late joiners
    // are provisioned by activateMembership, and Sync backfills either way.
    if (recipients.length === 0) {
      logger.info('No recipients yet — releasing assignments without fanout', {
        repositoryId: payload.repositoryId,
      });
    }

    const repositorySlug = repository.slug || titleToIdentifier(repository.title);
    const repos = await ensureReposForLogins(
      classroom,
      repository,
      repositorySlug,
      recipients,
      nanoid()
    );
    const findRepo = await repoFinderFor(classroom, repositorySlug, repos);

    for await (const assignment of assignments) {
      logger.info('Releasing assignment now', { title: assignment.title });

      const payloads = (
        await Promise.all(
          recipients.map(async login => {
            const studentRepo = findRepo(login);

            if (!studentRepo) {
              throw new Error(
                `GitRepo not found after provisioning for ${login} in classroom ${classroom.slug}`
              );
            }
            const repoName = studentRepo.name;

            // Skip repos that already have this assignment so a re-run (or a
            // retry after a partial failure) doesn't create duplicate issues.
            const existing = await ClassmojiService.gitRepoAssignment.findFirst({
              assignment_id: assignment.id,
              git_repo_id: studentRepo.id,
            });
            if (existing) return null;

            return {
              payload: {
                assignment,
                organization: gitOrg,
                repoName,
                studentRepo,
              },
              options: { tags: ctx.run.tags },
            };
          })
        )
      ).filter((p): p is NonNullable<typeof p> => p !== null);

      if (payloads.length > 0) {
        await createGithubRepositoryAssignmentTask.batchTriggerAndWait(payloads);
      }
      await publishAssignment(assignment.id);
    }
  },
});
