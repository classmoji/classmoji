import Tasks from '../index.ts';
import getPrisma from '@classmoji/database';
import { CLASSMOJI_BOT_EMAIL, ClassmojiService } from '@classmoji/services';
import { scopeGitlabId } from '@classmoji/utils';

/**
 * Gitlab webhooks, as the `webhook-gitlab*` tasks hand them over
 * (workflows/webhooks.ts): the counterpart of github.ts for Gitlab classrooms.
 *
 * Classmoji registers a project hook on each student project after creating it
 * (group hooks need a paid plan on gitlab.com), with the URL of its Gitlab's
 * endpoint and a token derived for that Gitlab from GITLAB_WEBHOOK_SECRET
 * (gitlabInstance.webhookSecret). Gitlab sends the token back in
 * `X-Gitlab-Token`, and Trigger.dev checks it against the endpoint's secret
 * before anything here runs.
 *
 * An endpoint holds ONE secret, so each Gitlab has its own endpoint
 * (gitlabInstance.webhookEndpointHost): `gitlab` for the default instance
 * (gitlab.com) and `gitlab-classmoji` for gitlab.classmoji.io. A school's
 * Gitlab admin can read the tokens on its projects, so an endpoint accepts
 * only events about projects of its own Gitlab (`instanceForEndpoint`): one
 * Gitlab can't speak for another. Every other Gitlab (a school's own)
 * delivers to the web app's receiver at its own URL, which stores the
 * delivery; `handleGitlabInstanceEvent` then handles it for that instance.
 *
 * Two events matter, each handled by the same task its Github counterpart uses:
 *  - Push Hook: a push to a student project's default branch is a REPO-mode
 *    submission. The hook is registered after the template setup pushes, so
 *    those never arrive here. A push to a classroom's content project
 *    refreshes its asset map instead.
 *  - Issue Hook: closing an ISSUE-mode assignment's issue submits it, and
 *    reopening un-submits. The issue's global id is the submission row's
 *    provider id. GitLab sends no event when an issue is deleted.
 *
 * Project and issue ids are only unique per instance, so ids are scoped by the
 * endpoint's instance before any lookup.
 */

interface GitLabPushPayload {
  object_kind?: string;
  ref?: string;
  before?: string;
  after?: string;
  total_commits_count?: number;
  commits?: Array<{
    added?: string[];
    modified?: string[];
    removed?: string[];
    author?: { email?: string };
  }>;
  project?: {
    id?: number;
    default_branch?: string;
    path_with_namespace?: string;
    web_url?: string;
  };
}

interface GitLabIssuePayload {
  object_kind?: string;
  object_attributes?: { id?: number; action?: string; closed_at?: string | null };
  project?: { web_url?: string };
}

/**
 * The instance an endpoint's event is about: null for the default instance,
 * its id for gitlab.classmoji.io, or undefined when the event must be ignored:
 * an endpoint that is not one of ours, a project on another Gitlab than the
 * endpoint's, or an instance Classmoji does not (yet) trust.
 */
export async function instanceForEndpoint(
  endpointId: string | null | undefined,
  webUrl: string | undefined
): Promise<string | null | undefined> {
  const svc = ClassmojiService.gitlabInstance;
  const expected = svc.webhookEndpointHost(endpointId);
  if (!expected || !webUrl) return undefined;
  let host: string | null;
  try {
    host = svc.normalizeHost(new URL(webUrl).origin);
  } catch {
    return undefined;
  }
  if (host !== expected) return undefined;
  if (host === svc.defaultHost()) return null;
  const found = await svc.findByHost(host);
  // A pending instance has no classrooms; nothing from it is trusted.
  if (!found || found.pending) return undefined;
  return found.id ?? undefined;
}

/**
 * One delivery the web app's receiver accepted for the Gitlab `instanceId`
 * (it checked the token or signature of that Gitlab). Returns false when the
 * event is not about a project of that Gitlab: its credentials speak for no
 * other.
 */
export async function handleGitlabInstanceEvent(
  instanceId: string,
  event: string | null | undefined,
  body: unknown,
  receivedAt: Date = new Date()
): Promise<boolean> {
  const svc = ClassmojiService.gitlabInstance;
  const webUrl = (body as { project?: { web_url?: string } } | null)?.project?.web_url;
  let host: string | null = null;
  try {
    host = webUrl ? svc.normalizeHost(new URL(webUrl).origin) : null;
  } catch {
    host = null;
  }
  const found = host ? await svc.findByHost(host) : null;
  // A pending instance has no classrooms; nothing from it is trusted. Nor is
  // a delivery stored before its Gitlab was disabled.
  if (!found || found.pending || found.disabled || found.id !== instanceId) return false;
  if (event === 'Push Hook') {
    await handlePush(body as GitLabPushPayload, instanceId, receivedAt);
  } else if (event === 'Issue Hook') {
    await handleIssue(body as GitLabIssuePayload, instanceId);
  }
  return true;
}

/** A deleted branch reports an all-zero `after`. */
const NULL_SHA = /^0+$/;

async function handlePush(
  data: GitLabPushPayload,
  instanceId: string | null,
  receivedAt: Date
): Promise<void> {
  const projectId = data.project?.id;
  const defaultBranch = data.project?.default_branch;
  if (projectId == null || !defaultBranch) return;
  if (data.ref !== `refs/heads/${defaultBranch}`) return;
  const deleted = !data.after || NULL_SHA.test(data.after);
  // Classmoji's own commits (the autograding CI file) are never a student
  // submitting; GitHub skips its bot's pushes the same way.
  const pushCommits = data.commits ?? [];
  const onlyClassmoji =
    pushCommits.length > 0 && pushCommits.every(c => c.author?.email === CLASSMOJI_BOT_EMAIL);

  if (!deleted && !onlyClassmoji) {
    const gitRepo = await getPrisma().gitRepo.findUnique({
      where: {
        provider_provider_id: {
          provider: 'GITLAB',
          provider_id: scopeGitlabId(instanceId, projectId),
        },
      },
      select: { id: true },
    });
    if (gitRepo) {
      await Tasks.repositoryPushHandlerTask.trigger(
        // GitLab's payload has no server push time; the task looks the push
        // up by its commit (GitLab's events API) and falls back to when the
        // delivery was received.
        { gitRepoId: gitRepo.id, pushedAt: receivedAt.toISOString(), sha: data.after },
        // One submission update per student repo at a time, in delivery order.
        { concurrencyKey: gitRepo.id }
      );
      return;
    }
  }

  // Otherwise it may be a classroom's content project, which lives in the
  // class subgroup (`<class subgroup>/<content_repo>`; older ones at the group
  // root, until moved).
  const fullPath = data.project?.path_with_namespace;
  if (!fullPath || !fullPath.includes('/')) return;
  const group = fullPath.slice(0, fullPath.lastIndexOf('/'));
  const repo = fullPath.slice(fullPath.lastIndexOf('/') + 1);
  const classroom = await getPrisma().classroom.findFirst({
    where: {
      content_repo: repo,
      git_organization: { provider: 'GITLAB', gitlab_instance_id: instanceId },
      OR: [{ git_namespace: group }, { git_organization: { login: group } }],
    },
    select: { id: true },
  });
  if (!classroom) return;

  // The sync reads the branch head and diffs the whole tree; `before`/`after`
  // are for its log only.
  await Tasks.contentAssetsSyncTask.trigger(
    {
      classroomId: classroom.id,
      reason: 'push' as const,
      before: data.before,
      after: data.after,
    },
    { concurrencyKey: classroom.id }
  );
}

/** GitLab's timestamps look like "2026-09-26 02:10:04 UTC"; normalise to ISO. */
function toIso(value: string | null | undefined): string {
  const parsed = value ? new Date(value.replace(' UTC', 'Z').replace(' ', 'T')) : null;
  return parsed && !Number.isNaN(parsed.getTime())
    ? parsed.toISOString()
    : new Date().toISOString();
}

async function handleIssue(data: GitLabIssuePayload, instanceId: string | null): Promise<void> {
  const attrs = data.object_attributes;
  const action = attrs?.action;
  if (attrs?.id == null || (action !== 'close' && action !== 'reopen')) return;

  // Only issues Classmoji opened for an ISSUE-mode assignment are ours.
  const issueId = scopeGitlabId(instanceId, attrs.id);
  const row = await getPrisma().gitRepoAssignment.findUnique({
    where: { provider_provider_id: { provider: 'GITLAB', provider_id: issueId } },
    select: { id: true },
  });
  if (!row) return;

  const payload = {
    provider: 'GITLAB' as const,
    issue: { id: issueId, closed_at: action === 'close' ? toIso(attrs.closed_at) : null },
  };
  if (action === 'close') {
    await Tasks.repositoryAssignmentClosedHandlerTask.trigger(payload);
  } else {
    await Tasks.repositoryAssignmentReopenedHandlerTask.trigger(payload);
  }
}

/**
 * One verified delivery on `endpointId` (`gitlab` or `gitlab-classmoji`).
 * `event` is the `X-Gitlab-Event` header; `receivedAt` is when Trigger.dev
 * took the delivery in. Returns false when the event was ignored because it
 * is not about a project of the endpoint's own Gitlab.
 */
export async function handleGitlabEvent(
  endpointId: string | null | undefined,
  event: string | null | undefined,
  body: unknown,
  receivedAt: Date = new Date()
): Promise<boolean> {
  const webUrl = (body as { project?: { web_url?: string } } | null)?.project?.web_url;
  const instanceId = await instanceForEndpoint(endpointId, webUrl);
  if (instanceId === undefined) return false;
  if (event === 'Push Hook') {
    await handlePush(body as GitLabPushPayload, instanceId, receivedAt);
  } else if (event === 'Issue Hook') {
    await handleIssue(body as GitLabIssuePayload, instanceId);
  }
  return true;
}
