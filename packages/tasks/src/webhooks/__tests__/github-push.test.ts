import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The `push` branch of the Github handler: which pushes reach a task, and
 * what they tell it.
 *
 * ── Why this is its own file ───────────────────────────────────────────────
 * Every other GitHub event dispatches off `payload.action`. A push has no
 * `action` at all — it is identified by the `x-github-event` header — so this
 * branch runs before the handler map and shares none of its logic.
 *
 * ── What must not happen here ──────────────────────────────────────────────
 * The App sees a push for EVERY repo in the org, and in a live classroom the
 * overwhelming majority are student assignment repos pushing all day. A push
 * that isn't a content repo must cost one indexed read and trigger nothing;
 * "no classroom" is the ordinary case, not an error.
 */

const contentAssetsSync = vi.fn().mockResolvedValue(undefined);
const pushHandler = vi.fn().mockResolvedValue(undefined);
const findFirst = vi.fn();
const gitRepoFindUnique = vi.fn();
const collabDocFindMany = vi.fn();

vi.mock('../../index.ts', () => ({
  default: {
    contentAssetsSyncTask: { trigger: contentAssetsSync },
    repositoryPushHandlerTask: { trigger: pushHandler },
  },
}));

vi.mock('@classmoji/database', () => {
  const prisma = () => ({
    classroom: { findFirst },
    gitRepo: { findUnique: gitRepoFindUnique },
    collabDoc: { findMany: collabDocFindMany },
    page: { findMany: vi.fn().mockResolvedValue([]) },
    slide: { findMany: vi.fn().mockResolvedValue([]) },
  });
  return { getPrisma: prisma, default: prisma };
});

const { handleGithubEvent } = await import('../github.ts');

interface PushOverrides {
  ref?: string;
  forced?: boolean;
  before?: string;
  after?: string;
  created?: boolean;
  deleted?: boolean;
  repo?: string;
  /** GitHub's numeric repository id; absent on the older-shaped payloads below. */
  repoId?: number;
  owner?: string;
  defaultBranch?: string;
  senderType?: string;
  commits?: { added?: string[]; modified?: string[]; removed?: string[] }[];
  /** repository.pushed_at: when GitHub received the push (epoch seconds, or ISO). */
  pushedAt?: number | string;
}

const pushBody = ({
  ref = 'refs/heads/main',
  forced = false,
  repo = 'content-cs101',
  owner = 'acme',
  defaultBranch = 'main',
  before = 'a'.repeat(40),
  after = 'b'.repeat(40),
  created = false,
  deleted = false,
  repoId,
  senderType = 'User',
  commits = [{ added: ['images/one.png'], modified: [], removed: [] }],
  pushedAt,
}: PushOverrides = {}): Record<string, unknown> => ({
  ref,
  before,
  after,
  created,
  deleted,
  forced,
  commits,
  repository: {
    ...(repoId !== undefined ? { id: repoId } : {}),
    name: repo,
    default_branch: defaultBranch,
    owner: { login: owner, name: owner },
    ...(pushedAt !== undefined ? { pushed_at: pushedAt } : {}),
  },
  sender: { login: 'someone', type: senderType },
});

/** When Trigger.dev took the delivery in: well before "now", so the two differ. */
const RECEIVED_AT = new Date('2026-09-01T10:00:00.000Z');

const push = (body: Record<string, unknown>, receivedAt: Date = RECEIVED_AT) =>
  handleGithubEvent('push', body, receivedAt);

beforeEach(() => {
  contentAssetsSync.mockClear();
  pushHandler.mockClear();
  findFirst.mockReset();
  gitRepoFindUnique.mockReset();
  collabDocFindMany.mockReset().mockResolvedValue([]);
  // The default: this repo IS a classroom's content repo, and no student repo.
  findFirst.mockResolvedValue({ id: 'classroom-1' });
  gitRepoFindUnique.mockResolvedValue(null);
});

/**
 * A push to a STUDENT repo is a submission (REPO-mode assignments). The
 * lookup is by GitHub's repository id, checked before the content-repo path
 * because student pushes are the common case.
 */
describe('a push to a student repo is a submission', () => {
  const STUDENT = { repo: 'cs101-lab-1-alice', repoId: 4242 };

  it("records GitHub's server-side push time, even when the webhook arrives late", async () => {
    gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });
    const pushedAtSeconds = Math.floor(Date.now() / 1000) - 3 * 3600; // 3h ago

    // Received just now: the push's own time still wins.
    await push(pushBody({ ...STUDENT, pushedAt: pushedAtSeconds }), new Date());

    const [payload] = pushHandler.mock.calls[0] as [{ pushedAt: string }];
    expect(new Date(payload.pushedAt).getTime()).toBe(pushedAtSeconds * 1000);
  });

  it('reads a pushed_at given as an ISO string', async () => {
    gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });

    await push(pushBody({ ...STUDENT, pushedAt: '2026-08-30T08:15:00Z' }));

    const [payload] = pushHandler.mock.calls[0] as [{ pushedAt: string }];
    expect(payload.pushedAt).toBe('2026-08-30T08:15:00.000Z');
  });

  it("passes the push's Github sender login (and nothing else of it) on to the handler", async () => {
    gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });

    await push(pushBody(STUDENT));

    const [payload] = pushHandler.mock.calls[0] as [Record<string, unknown>];
    expect(payload).toEqual({
      gitRepoId: 'gitrepo-1',
      pushedAt: expect.any(String),
      sender: 'someone',
    });
  });

  it('sends a null sender when the payload names none', async () => {
    gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });
    const body = pushBody(STUDENT);
    delete body.sender;

    await push(body);

    const [payload] = pushHandler.mock.calls[0] as [Record<string, unknown>];
    expect(payload.sender).toBeNull();
  });

  describe('with no usable server time, the time the delivery was received', () => {
    it('uses receivedAt when the push carries no pushed_at', async () => {
      gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });

      await push(pushBody(STUDENT));

      const [payload] = pushHandler.mock.calls[0] as [{ pushedAt: string }];
      // The run's creation time, not the moment the handler happened to run
      // (a retried or queued run would otherwise record a later time).
      expect(payload.pushedAt).toBe(RECEIVED_AT.toISOString());
    });

    it('ignores a pushed_at in the future and uses receivedAt', async () => {
      gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });

      await push(
        pushBody({
          ...STUDENT,
          pushedAt: Math.floor(Date.now() / 1000) + 86400,
        })
      );

      const [payload] = pushHandler.mock.calls[0] as [{ pushedAt: string }];
      expect(payload.pushedAt).toBe(RECEIVED_AT.toISOString());
    });

    it('ignores a pushed_at that is not a time and uses receivedAt', async () => {
      gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });

      await push(pushBody({ ...STUDENT, pushedAt: 'not a date' }));

      const [payload] = pushHandler.mock.calls[0] as [{ pushedAt: string }];
      expect(payload.pushedAt).toBe(RECEIVED_AT.toISOString());
    });

    it('falls back to now when the caller gives no receivedAt', async () => {
      gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });
      const before = Date.now();

      await handleGithubEvent('push', pushBody(STUDENT));

      const [payload] = pushHandler.mock.calls[0] as [{ pushedAt: string }];
      const recorded = new Date(payload.pushedAt).getTime();
      expect(recorded).toBeGreaterThanOrEqual(before);
      expect(recorded).toBeLessThanOrEqual(Date.now());
    });
  });

  it('hands a default-branch push to the push handler, one run per repo at a time', async () => {
    gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });

    await push(pushBody(STUDENT));

    expect(gitRepoFindUnique).toHaveBeenCalledWith({
      where: {
        provider_provider_id: { provider: 'GITHUB', provider_id: '4242' },
      },
      select: { id: true },
    });
    expect(pushHandler).toHaveBeenCalledTimes(1);
    expect(pushHandler).toHaveBeenCalledWith(
      {
        gitRepoId: 'gitrepo-1',
        pushedAt: RECEIVED_AT.toISOString(),
        sender: 'someone',
      },
      { concurrencyKey: 'gitrepo-1' }
    );
    // A student repo is never also a content repo; the sync is not consulted.
    expect(findFirst).not.toHaveBeenCalled();
    expect(contentAssetsSync).not.toHaveBeenCalled();
  });

  it('ignores a push to a branch other than the default', async () => {
    gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });

    await push(pushBody({ ...STUDENT, ref: 'refs/heads/feature' }));

    expect(pushHandler).not.toHaveBeenCalled();
    expect(gitRepoFindUnique).not.toHaveBeenCalled();
  });

  it('ignores a tag whose name is the default branch', async () => {
    gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });

    await push(pushBody({ ...STUDENT, ref: 'refs/tags/main' }));

    expect(pushHandler).not.toHaveBeenCalled();
    expect(gitRepoFindUnique).not.toHaveBeenCalled();
  });

  it('ignores a branch deletion', async () => {
    gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });

    await push(
      pushBody({
        ...STUDENT,
        deleted: true,
        after: '0'.repeat(40),
        commits: [],
      })
    );

    expect(pushHandler).not.toHaveBeenCalled();
  });

  it("ignores a bot's push (Classmoji's own workflow commits)", async () => {
    gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });

    await push(pushBody({ ...STUDENT, senderType: 'Bot' }));

    expect(pushHandler).not.toHaveBeenCalled();
    expect(gitRepoFindUnique).not.toHaveBeenCalled();
  });

  it('falls through to the content-repo path when no student repo matches', async () => {
    gitRepoFindUnique.mockResolvedValue(null);

    await push(pushBody({ repoId: 7, repo: 'content-cs101' }));

    expect(pushHandler).not.toHaveBeenCalled();
    expect(contentAssetsSync).toHaveBeenCalledTimes(1);
  });
});

describe('which pushes are ours', () => {
  it('triggers the sync for a push to a content repo', async () => {
    const body = pushBody({
      commits: [
        { added: ['images/one.png'], modified: [], removed: [] },
        {
          added: [],
          modified: ['pages/intro.md'],
          removed: ['images/old.png'],
        },
      ],
    });

    await push(body);

    expect(findFirst).toHaveBeenCalledWith({
      where: {
        content_repo: 'content-cs101',
        git_organization: { login: 'acme' },
      },
      select: {
        id: true,
        collab_enabled: true,
        git_organization: {
          select: { provider: true, github_installation_id: true, login: true },
        },
      },
    });
    expect(contentAssetsSync).toHaveBeenCalledTimes(1);
    expect(contentAssetsSync).toHaveBeenCalledWith(
      {
        classroomId: 'classroom-1',
        reason: 'push',
        before: 'a'.repeat(40),
        after: 'b'.repeat(40),
      },
      // One sync per classroom at a time, so a burst of pushes reads the head
      // one run at a time.
      { concurrencyKey: 'classroom-1' }
    );
  });

  /** The commits the push spans, for the sync run's log. */
  it('reports the commits the push spans', async () => {
    await push(pushBody({ before: 'c'.repeat(40), after: 'd'.repeat(40) }));

    const payload = contentAssetsSync.mock.calls[0][0];
    expect(payload.before).toBe('c'.repeat(40));
    expect(payload.after).toBe('d'.repeat(40));
  });

  /** GitHub sends 40 zeros as `before` when a ref is CREATED. Forwarded as-is. */
  it('forwards the all-zero before of a branch-creation push', async () => {
    await push(pushBody({ before: '0'.repeat(40), created: true }));

    expect(contentAssetsSync).toHaveBeenCalledTimes(1);
    expect(contentAssetsSync.mock.calls[0][0].before).toBe('0'.repeat(40));
  });

  /**
   * `created` and `deleted` are fields the handler has no opinion about. It
   * must not choke on them: a run that fails is retried and then left failed,
   * and a map that silently stops converging.
   */
  it('handles created/deleted push flags without breaking', async () => {
    await expect(
      push(pushBody({ created: true, before: '0'.repeat(40) }))
    ).resolves.toBeUndefined();

    contentAssetsSync.mockClear();

    await expect(
      push(pushBody({ deleted: true, after: '0'.repeat(40), commits: [] }))
    ).resolves.toBeUndefined();
    expect(contentAssetsSync).toHaveBeenCalledTimes(1);
    expect(contentAssetsSync.mock.calls[0][0].after).toBe('0'.repeat(40));
  });

  /**
   * The load-bearing exit. Student repos push constantly and none of them are
   * content repos, so this path must stop at the classroom lookup.
   */
  it('ignores a push to a repo no classroom claims as its content repo', async () => {
    findFirst.mockResolvedValue(null);

    await push(pushBody({ repo: 'cs101-assignment-1-alice' }));

    expect(contentAssetsSync).not.toHaveBeenCalled();
    expect(pushHandler).not.toHaveBeenCalled();
  });

  /**
   * Pages render from the default branch, so a feature branch changes nothing
   * anybody can see — and must not cost even the classroom lookup.
   */
  it('ignores a push to a branch that is not the default one', async () => {
    await push(pushBody({ ref: 'refs/heads/draft-week-3' }));

    expect(findFirst).not.toHaveBeenCalled();
    expect(contentAssetsSync).not.toHaveBeenCalled();
  });

  it('follows the repo default branch rather than assuming main', async () => {
    await push(pushBody({ ref: 'refs/heads/trunk', defaultBranch: 'trunk' }));

    expect(contentAssetsSync).toHaveBeenCalledTimes(1);
  });

  it('ignores a push whose payload names no repository, owner or default branch', async () => {
    for (const drop of ['name', 'owner', 'default_branch']) {
      const body = pushBody();
      delete (body.repository as Record<string, unknown>)[drop];
      await push(body);
    }
    await push({ ref: 'refs/heads/main' });

    expect(gitRepoFindUnique).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
    expect(contentAssetsSync).not.toHaveBeenCalled();
  });

  it('does not route a non-push event through the push handler', async () => {
    await handleGithubEvent('issues', { action: 'totally_unknown_action_xyz' }, RECEIVED_AT);
    // A push-shaped body under another event name is not a push.
    await handleGithubEvent('create', pushBody({ repoId: 4242 }), RECEIVED_AT);

    expect(gitRepoFindUnique).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
    expect(contentAssetsSync).not.toHaveBeenCalled();
    expect(pushHandler).not.toHaveBeenCalled();
  });
});

describe('what the task is told about the push', () => {
  /**
   * The sync reads the branch head and diffs the whole tree, so no list of
   * changed paths, force flag or commit count is sent: a force-push, a capped
   * commit list or a dropped earlier delivery all come out right the same way.
   */
  it('sends no diff, whatever the push held', async () => {
    const commits = Array.from({ length: 25 }, (_unused, index) => ({
      added: [`images/${index}.png`],
      modified: [],
      removed: [],
    }));

    await push(pushBody({ commits, forced: true }));

    expect(contentAssetsSync).toHaveBeenCalledTimes(1);
    expect(Object.keys(contentAssetsSync.mock.calls[0][0]).sort()).toEqual([
      'after',
      'before',
      'classroomId',
      'reason',
    ]);
  });

  it('still triggers on a push whose commits touched no files', async () => {
    await push(pushBody({ commits: [] }));

    expect(contentAssetsSync).toHaveBeenCalledTimes(1);
  });

  it('lets a failed sync trigger fail the run, so it is retried', async () => {
    contentAssetsSync.mockRejectedValueOnce(new Error('trigger.dev down'));

    await expect(push(pushBody())).rejects.toThrow('trigger.dev down');
  });
});
