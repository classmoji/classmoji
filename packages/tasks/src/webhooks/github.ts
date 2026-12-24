import Tasks from '../index.ts';
import getPrisma from '@classmoji/database';
import {
  createCollabExternalTrigger,
  createGithubCompare,
  notifyCollabOfPush,
  type CollabPrisma,
} from './collabExternal.ts';

/**
 * Github App webhooks, as the `webhook-github` task hands them over
 * (workflows/webhooks.ts). Trigger.dev has already checked the delivery's
 * signature against the endpoint's secret; this decides what the event is to
 * Classmoji and starts the task that acts on it.
 */

const triggerCollabExternal = createCollabExternalTrigger();

/**
 * Any Github webhook payload. Each handler checks for the object it needs:
 * the payload is outside input, whatever its declared type.
 */
type WebhookEvent = Record<string, unknown> & {
  action?: string;
  issue?: { id?: number | string } | null;
  organization?: { id?: number | string } | null;
  installation?: unknown;
};

/**
 * Handlers keyed `${X-GitHub-Event}.${action}`.
 *
 * `action` alone does not identify a webhook: GitHub reuses the same words
 * across unrelated events. `created` is sent for an installation, a repository,
 * a project card, an issue comment and more; `deleted` likewise. Dispatching on
 * it alone made this router's job to *guess* which event it was looking at from
 * the payload's shape — and one wrong guess writes or clears an org's GitHub
 * App installation id. The event name is in the header; use it.
 *
 * The payload guards that remain answer a different question — "does this
 * delivery carry the object the task needs" — and are not a substitute for the
 * event name.
 *
 * The App is installed on organizations that never made a classroom, or made
 * one and moved on. GitHub keeps sending their events regardless: every issue
 * closed in any of their repos, every member they add. So each handler that
 * can decide from the database whether the payload is ours does so HERE, with
 * one indexed read, and triggers nothing when it is not: a miss ends this
 * (small, short) run and starts no other. The tasks repeat the same lookup as
 * a second line of defense.
 */

/** The GitRepoAssignment row an ISSUE-mode issue submits through, if any. */
async function isTrackedIssue(data: WebhookEvent): Promise<boolean> {
  if (data.issue?.id == null) return false;
  const row = await getPrisma().gitRepoAssignment.findUnique({
    where: { provider_provider_id: { provider: 'GITHUB', provider_id: String(data.issue.id) } },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Whether the organization in the payload has at least one classroom.
 *
 * A GitOrganization row alone is not enough: installing the App creates one,
 * and plenty of orgs stop there. The member-added task activates the joiner's
 * classroom memberships on this org, so with no classroom it has nothing to
 * do; gating on the classroom, through the org's provider id in one joined
 * read, is what turns those installs' joiners into a query instead of a run.
 */
async function isTrackedOrganization(data: WebhookEvent): Promise<boolean> {
  if (data.organization?.id == null) return false;
  const row = await getPrisma().classroom.findFirst({
    where: {
      git_organization: { provider: 'GITHUB', provider_id: String(data.organization.id) },
    },
    select: { id: true },
  });
  return row !== null;
}

const githubWebhookHandlers: Record<string, (data: WebhookEvent) => Promise<void>> = {
  // ISSUE-mode submissions: the issue id is the GitRepoAssignment's provider
  // id. Any other issue in the org (a REPO-mode student repo, a content repo,
  // a repo that has nothing to do with Classmoji) is not ours.
  'issues.closed': async (data: WebhookEvent) => {
    if (await isTrackedIssue(data)) {
      await Tasks.repositoryAssignmentClosedHandlerTask.trigger(
        data as unknown as Parameters<typeof Tasks.repositoryAssignmentClosedHandlerTask.trigger>[0]
      );
    }
  },

  'issues.reopened': async (data: WebhookEvent) => {
    if (await isTrackedIssue(data)) {
      await Tasks.repositoryAssignmentReopenedHandlerTask.trigger(
        data as unknown as Parameters<
          typeof Tasks.repositoryAssignmentReopenedHandlerTask.trigger
        >[0]
      );
    }
  },

  'issues.deleted': async (data: WebhookEvent) => {
    if (await isTrackedIssue(data)) {
      await Tasks.repositoryAssignmentDeletedHandlerTask.trigger(
        data as unknown as Parameters<
          typeof Tasks.repositoryAssignmentDeletedHandlerTask.trigger
        >[0]
      );
    }
  },

  // A brand-new member of a GitHub org that has a classroom. An org that
  // installed the App and never created one has joiners with nothing to
  // activate.
  'organization.member_added': async (data: WebhookEvent) => {
    if (await isTrackedOrganization(data)) {
      await Tasks.memberAddedHandlerTask.trigger(
        data as unknown as Parameters<typeof Tasks.memberAddedHandlerTask.trigger>[0]
      );
    }
  },

  'installation.created': async (data: WebhookEvent) => {
    if (data.installation) {
      await Tasks.newInstallationHandlerTask.trigger(
        data as unknown as Parameters<typeof Tasks.newInstallationHandlerTask.trigger>[0]
      );
    }
  },

  'installation.deleted': async (data: WebhookEvent) => {
    if (data.installation) {
      await Tasks.appUninstalledHandlerTask.trigger(
        data as unknown as Parameters<typeof Tasks.appUninstalledHandlerTask.trigger>[0]
      );
    }
  },

  // A suspended installation still exists but mints no tokens, so the org has
  // to stop claiming it is connected — and `unsuspend` has to put the id back,
  // or a suspend/unsuspend round trip silently leaves the org disconnected
  // forever with nothing in the log to say why.
  'installation.suspend': async (data: WebhookEvent) => {
    if (data.installation) {
      await Tasks.appSuspendedHandlerTask.trigger(
        data as unknown as Parameters<typeof Tasks.appSuspendedHandlerTask.trigger>[0]
      );
    }
  },

  'installation.unsuspend': async (data: WebhookEvent) => {
    if (data.installation) {
      await Tasks.appUnsuspendedHandlerTask.trigger(
        data as unknown as Parameters<typeof Tasks.appUnsuspendedHandlerTask.trigger>[0]
      );
    }
  },
};

/**
 * GitHub's push payload holds at most 2048 commits in `commits[]` (webhook
 * docs, "push"); a push with more has a diff we cannot see the whole of.
 */
const GITHUB_PUSH_COMMIT_CAP = 2048;

interface PushCommit {
  id?: string;
  message?: string;
  added?: string[];
  modified?: string[];
  removed?: string[];
}

interface PushEventPayload {
  ref?: string;
  forced?: boolean;
  /** True when the push deleted the ref (then `after` is all zeros). */
  deleted?: boolean;
  /** The commit the branch pointed at BEFORE this push. */
  before?: string;
  /** The commit it points at now. */
  after?: string;
  commits?: PushCommit[];
  repository?: {
    /** GitHub's numeric repository id; GitRepo.provider_id holds it as a string. */
    id?: number | string;
    name?: string;
    default_branch?: string;
    owner?: { id?: number | string; login?: string; name?: string };
    /** When GitHub's servers received the push (epoch seconds). Server-set. */
    pushed_at?: number | string;
  };
  sender?: { login?: string; type?: string };
}

/**
 * When the push reached GitHub: the payload's server-set `pushed_at`, which
 * holds even for a delayed or redelivered webhook. Never the commit date (the
 * author's clock). Falls back to when the delivery was received (`receivedAt`)
 * when absent or implausible.
 */
function serverPushTime(pushedAt: number | string | undefined, receivedAt: Date): string {
  const ms = typeof pushedAt === 'number' ? pushedAt * 1000 : pushedAt ? Date.parse(pushedAt) : NaN;
  return Number.isFinite(ms) && ms <= Date.now() + 60_000
    ? new Date(ms).toISOString()
    : receivedAt.toISOString();
}

/**
 * A push is two things, checked in the order they are likely.
 *
 * To a STUDENT repo (the overwhelming majority of pushes the App sees) it is
 * the submission for every published REPO-mode assignment that submits
 * through that repo. The time recorded is when GitHub received the push
 * (`repository.pushed_at`, server-set, so a late redelivery still records the
 * real time), never the
 * commit's own timestamp, which is the author's clock and trivially
 * back-dated. Branch deletions and pushes by bots are ignored: Classmoji's
 * own autograde workflow commits to every student repo whenever tests change,
 * and those must not count as anyone submitting.
 *
 * To a classroom's CONTENT repo it refreshes that classroom's asset map and,
 * for a live-editing classroom, hands changed pages/decks to the collab
 * service. No classroom simply means "not ours to care about", never an error.
 *
 * Only the repo's DEFAULT branch counts for either: pages render from it, and
 * a feature branch is not a submission until it lands.
 */
async function handlePush(data: PushEventPayload, receivedAt: Date): Promise<void> {
  const repo = data.repository?.name;
  const owner = data.repository?.owner?.login;
  const defaultBranch = data.repository?.default_branch;
  const ownerId = data.repository?.owner?.id;

  if (!repo || !owner || !defaultBranch) return;
  if (data.ref !== `refs/heads/${defaultBranch}`) return;

  // A branch deletion is not a submission (the content sync below still wants
  // to hear about it, since it tracks the branch's state).
  const providerRepoId = data.repository?.id;
  if (providerRepoId != null && !data.deleted && data.sender?.type !== 'Bot') {
    const gitRepo = await getPrisma().gitRepo.findUnique({
      where: { provider_provider_id: { provider: 'GITHUB', provider_id: String(providerRepoId) } },
      select: { id: true },
    });
    if (gitRepo) {
      await Tasks.repositoryPushHandlerTask.trigger(
        {
          gitRepoId: gitRepo.id,
          pushedAt: serverPushTime(data.repository?.pushed_at, receivedAt),
          // Who pushed, on Github's side: the submission's system row names them.
          sender: typeof data.sender?.login === 'string' ? data.sender.login : null,
        },
        // One submission update per student repo at a time, in delivery order.
        { concurrencyKey: gitRepo.id }
      );
      return;
    }
  }

  const classroom = await getPrisma().classroom.findFirst({
    where: {
      content_repo: repo,
      // The org by GitHub's immutable id when the payload has it (a renamed
      // org keeps it; its login changes), else by login.
      git_organization:
        ownerId != null ? { provider: 'GITHUB', provider_id: String(ownerId) } : { login: owner },
    },
    select: {
      id: true,
      collab_enabled: true,
      git_organization: {
        select: { provider: true, github_installation_id: true, login: true },
      },
    },
  });

  if (!classroom) return;

  const commits = data.commits ?? [];

  // Live editing: tell the collab service about an outside push so the live
  // doc merges it in (see collabExternal.ts). Runs for a flagged classroom and
  // for one with leftover collab_docs rows (notify checks). Started first and
  // awaited at the end: it never throws, so it can't break the sync, and the
  // run must not finish while it is still working.
  let collabNotice: Promise<boolean> = Promise.resolve(true);
  let told = true;
  if (!data.deleted && data.after) {
    collabNotice = notifyCollabOfPush(
      {
        classroomId: classroom.id,
        collabEnabled: classroom.collab_enabled,
        after: data.after,
        before: data.before ?? null,
        commits,
        complete: commits.length < GITHUB_PUSH_COMMIT_CAP,
        forced: Boolean(data.forced),
        sender: data.sender,
      },
      {
        prisma: getPrisma() satisfies CollabPrisma,
        trigger: triggerCollabExternal,
        compare: createGithubCompare(classroom.git_organization, owner, repo),
      }
    );
  }

  try {
    await Tasks.contentAssetsSyncTask.trigger(
      {
        classroomId: classroom.id,
        reason: 'push' as const,
        // For the run's log only: the sync reads the branch head and diffs the
        // whole tree, so it needs no list of changed paths.
        before: data.before,
        after: data.after,
      },
      // One sync per classroom at a time, so a burst of pushes reads the head
      // one run at a time and the later runs skip as already level.
      { concurrencyKey: classroom.id }
    );
  } finally {
    told = await collabNotice;
  }
  // A live doc that was not told never merges this push, and its next
  // checkpoint overwrites it. Fail the run: the retry handles the push again
  // (everything above is safe to repeat).
  if (!told) throw new Error('A live document could not be told about this push');
}

/**
 * One verified delivery. `event` is the `X-GitHub-Event` header; `receivedAt`
 * is when Trigger.dev took the delivery in (the run's creation time), the
 * fallback for a push that carries no server time.
 */
export async function handleGithubEvent(
  event: string | null | undefined,
  data: WebhookEvent,
  receivedAt: Date = new Date()
): Promise<void> {
  // `push` has no `action` field, so the handler map above can never see
  // it: the event name lives in the header instead.
  if (event === 'push') {
    await handlePush(data as PushEventPayload, receivedAt);
    return;
  }

  const action = typeof data?.action === 'string' ? data.action : undefined;
  const handler = event && action ? githubWebhookHandlers[`${event}.${action}`] : undefined;
  if (handler) await handler(data);
}
