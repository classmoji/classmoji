import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CLASSMOJI_BOT_EMAIL } from '@classmoji/utils';

/**
 * Gitlab project hooks, as the `webhook-gitlab` and `webhook-gitlab-classmoji`
 * tasks hand them to `handleGitlabEvent`.
 *
 * Trigger.dev has already matched `X-Gitlab-Token` against the endpoint's one
 * secret. What is left to decide here, and what these tests pin, is WHOSE
 * events an endpoint takes: a school's Gitlab admin can read the token on its
 * projects, so an endpoint accepts only events about projects of its own
 * Gitlab, and ids are scoped by that Gitlab before any lookup.
 *
 * The host rules run for real (`gitlabInstance.service.ts`, over a faked
 * `gitlab_instances` table), so a change to `webhookEndpointHost`,
 * `normalizeHost` or `findByHost` that opened an endpoint to another Gitlab
 * fails here.
 *
 * A school's own Gitlab delivers to the web app instead, which checks the
 * delivery against that Gitlab's credentials and stores it;
 * `handleGitlabInstanceEvent` then takes it for that instance, under the same
 * rule: only events about that Gitlab's own projects.
 */

const pushHandler = vi.fn();
const contentAssetsSync = vi.fn();
const closedHandler = vi.fn();
const reopenedHandler = vi.fn();
const gitRepoFindUnique = vi.fn();
const classroomFindFirst = vi.fn();
const assignmentFindUnique = vi.fn();
const instanceFindUnique = vi.fn();

vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: vi.fn() },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../index.ts', () => ({
  default: {
    repositoryPushHandlerTask: { trigger: (...a: unknown[]) => pushHandler(...a) },
    contentAssetsSyncTask: { trigger: (...a: unknown[]) => contentAssetsSync(...a) },
    repositoryAssignmentClosedHandlerTask: { trigger: (...a: unknown[]) => closedHandler(...a) },
    repositoryAssignmentReopenedHandlerTask: {
      trigger: (...a: unknown[]) => reopenedHandler(...a),
    },
  },
}));

vi.mock('@classmoji/database', () => {
  const prisma = () => ({
    gitRepo: { findUnique: (...a: unknown[]) => gitRepoFindUnique(...a) },
    classroom: { findFirst: (...a: unknown[]) => classroomFindFirst(...a) },
    gitRepoAssignment: { findUnique: (...a: unknown[]) => assignmentFindUnique(...a) },
    gitLabInstance: { findUnique: (...a: unknown[]) => instanceFindUnique(...a) },
  });
  return { getPrisma: prisma, default: prisma };
});

// The real instance service (hosts, endpoints), without the rest of services.
vi.mock('@classmoji/services', async () => {
  const gitlabInstance = await vi.importActual<
    typeof import('../../../../services/src/classmoji/gitlabInstance.service.ts')
  >('../../../../services/src/classmoji/gitlabInstance.service.ts');
  return { CLASSMOJI_BOT_EMAIL: 'hello@classmoji.com', ClassmojiService: { gitlabInstance } };
});

const { handleGitlabEvent, handleGitlabInstanceEvent, instanceForEndpoint } =
  await import('../gitlab.ts');

const GITLAB_COM = 'https://gitlab.com';
const CLASSMOJI = 'https://gitlab.classmoji.io';
const SCHOOL = 'https://gitlab.school.edu';
const CLASSMOJI_INSTANCE = 'inst-classmoji';
const SCHOOL_INSTANCE = 'inst-school';

/** The `gitlab_instances` rows, by host. */
let instances: Record<string, { id: string; approved_at: Date | null; disabled_at: Date | null }>;

const RECEIVED_AT = new Date('2026-09-01T10:00:00.000Z');
const HEAD = 'b'.repeat(40);

const pushEvent = (host: string, overrides: Record<string, unknown> = {}) => ({
  object_kind: 'push',
  ref: 'refs/heads/main',
  before: 'a'.repeat(40),
  after: HEAD,
  commits: [{ added: [], modified: ['main.py'], removed: [], author: { email: 'ada@school.edu' } }],
  project: {
    id: 77,
    default_branch: 'main',
    path_with_namespace: 'school/cs1/projects/lab-1-ada',
    web_url: `${host}/school/cs1/projects/lab-1-ada`,
  },
  ...overrides,
});

const issueEvent = (host: string, action: string, attrs: Record<string, unknown> = {}) => ({
  object_kind: 'issue',
  object_attributes: { id: 501, action, closed_at: '2026-09-26 02:10:04 UTC', ...attrs },
  project: { web_url: `${host}/school/cs1/projects/lab-1-ada` },
});

const nothingStarted = () =>
  [pushHandler, contentAssetsSync, closedHandler, reopenedHandler].every(
    fn => fn.mock.calls.length === 0
  );
const nothingLookedUp = () =>
  [gitRepoFindUnique, classroomFindFirst, assignmentFindUnique].every(
    fn => fn.mock.calls.length === 0
  );

const ENV_KEYS = [
  'GITLAB_URL',
  'GITLAB_ISSUER',
  'GITLAB_CLIENT_ID',
  'GITLAB_CLIENT_SECRET',
  'GITLAB_ALLOW_PRIVATE_HOSTS',
] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  for (const fn of [pushHandler, contentAssetsSync, closedHandler, reopenedHandler]) {
    fn.mockReset().mockResolvedValue({ id: 'run_1' });
  }
  // By default every project and issue IS one of ours, whatever id it is
  // looked up by: an event that gets past the endpoint check would start a
  // task, so "nothing started" below means the endpoint refused it.
  gitRepoFindUnique.mockReset().mockResolvedValue({ id: 'gitrepo-1' });
  classroomFindFirst.mockReset().mockResolvedValue({ id: 'classroom-1' });
  assignmentFindUnique.mockReset().mockResolvedValue({ id: 'gra-1' });
  instances = {
    [CLASSMOJI]: { id: CLASSMOJI_INSTANCE, approved_at: new Date('2026-01-01'), disabled_at: null },
    [SCHOOL]: { id: SCHOOL_INSTANCE, approved_at: new Date('2026-01-01'), disabled_at: null },
  };
  instanceFindUnique
    .mockReset()
    .mockImplementation(async ({ where }: { where: { host?: string } }) => {
      const row = where.host ? instances[where.host] : undefined;
      return row ? { host: where.host, ...row } : null;
    });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('the default endpoint (`gitlab`) takes only the default Gitlab’s events', () => {
  it('accepts a gitlab.com push and looks the project up by its bare id', async () => {
    await expect(
      handleGitlabEvent('gitlab', 'Push Hook', pushEvent(GITLAB_COM), RECEIVED_AT)
    ).resolves.toBe(true);

    expect(gitRepoFindUnique).toHaveBeenCalledWith({
      where: { provider_provider_id: { provider: 'GITLAB', provider_id: '77' } },
      select: { id: true },
    });
    expect(pushHandler).toHaveBeenCalledTimes(1);
    // The default instance is env-configured: no instance row is read for it.
    expect(instanceFindUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['gitlab.classmoji.io (which has its own endpoint)', CLASSMOJI],
    ['an approved school Gitlab', SCHOOL],
    ['a Gitlab Classmoji has never heard of', 'https://gitlab.evil.example'],
    ['a host that only starts with the default one', 'https://gitlab.com.evil.example'],
    ['the default host on another port', 'https://gitlab.com:8443'],
    ['the default host over plain http', 'http://gitlab.com'],
  ])('ignores a push whose project is on %s, starting nothing', async (_label, host) => {
    await expect(
      handleGitlabEvent('gitlab', 'Push Hook', pushEvent(host), RECEIVED_AT)
    ).resolves.toBe(false);
    await expect(
      handleGitlabEvent('gitlab', 'Issue Hook', issueEvent(host, 'close'), RECEIVED_AT)
    ).resolves.toBe(false);

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('follows GITLAB_URL: a self-hosted default takes its own events and not gitlab.com’s', async () => {
    process.env.GITLAB_URL = 'https://git.school.example/';

    await expect(
      handleGitlabEvent('gitlab', 'Push Hook', pushEvent('https://git.school.example'), RECEIVED_AT)
    ).resolves.toBe(true);
    expect(pushHandler).toHaveBeenCalledTimes(1);

    pushHandler.mockClear();
    await expect(
      handleGitlabEvent('gitlab', 'Push Hook', pushEvent(GITLAB_COM), RECEIVED_AT)
    ).resolves.toBe(false);
    expect(pushHandler).not.toHaveBeenCalled();
  });

  it('matches the project host whatever its case, path or trailing slash', async () => {
    const event = pushEvent(GITLAB_COM);
    event.project.web_url = 'https://GitLab.com/school/cs1/projects/lab-1-ada/';

    await expect(handleGitlabEvent('gitlab', 'Push Hook', event, RECEIVED_AT)).resolves.toBe(true);
    expect(pushHandler).toHaveBeenCalledTimes(1);
  });
});

describe('the `gitlab-classmoji` endpoint takes only gitlab.classmoji.io’s events', () => {
  it('accepts its own push, with the project id scoped by the instance id', async () => {
    await expect(
      handleGitlabEvent('gitlab-classmoji', 'Push Hook', pushEvent(CLASSMOJI), RECEIVED_AT)
    ).resolves.toBe(true);

    expect(instanceFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { host: CLASSMOJI } })
    );
    expect(gitRepoFindUnique).toHaveBeenCalledWith({
      where: {
        provider_provider_id: { provider: 'GITLAB', provider_id: `${CLASSMOJI_INSTANCE}:77` },
      },
      select: { id: true },
    });
    expect(pushHandler).toHaveBeenCalledWith(
      { gitRepoId: 'gitrepo-1', pushedAt: RECEIVED_AT.toISOString(), sha: HEAD },
      { concurrencyKey: 'gitrepo-1' }
    );
  });

  it('scopes an issue id by the instance id, in the lookup and in the payload', async () => {
    await expect(
      handleGitlabEvent(
        'gitlab-classmoji',
        'Issue Hook',
        issueEvent(CLASSMOJI, 'close'),
        RECEIVED_AT
      )
    ).resolves.toBe(true);

    const scoped = `${CLASSMOJI_INSTANCE}:501`;
    expect(assignmentFindUnique).toHaveBeenCalledWith({
      where: { provider_provider_id: { provider: 'GITLAB', provider_id: scoped } },
      select: { id: true },
    });
    expect(closedHandler).toHaveBeenCalledWith({
      provider: 'GITLAB',
      issue: { id: scoped, closed_at: '2026-09-26T02:10:04.000Z' },
    });
  });

  it('scopes the content project lookup by the instance id', async () => {
    gitRepoFindUnique.mockResolvedValue(null);
    const event = pushEvent(CLASSMOJI);
    event.project.path_with_namespace = 'school/cs1/content-cs1';

    await expect(
      handleGitlabEvent('gitlab-classmoji', 'Push Hook', event, RECEIVED_AT)
    ).resolves.toBe(true);

    expect(classroomFindFirst).toHaveBeenCalledWith({
      where: {
        content_repo: 'content-cs1',
        git_organization: { provider: 'GITLAB', gitlab_instance_id: CLASSMOJI_INSTANCE },
        OR: [{ git_namespace: 'school/cs1' }, { git_organization: { login: 'school/cs1' } }],
      },
      select: { id: true },
    });
    expect(contentAssetsSync).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['gitlab.com', GITLAB_COM],
    ['an approved school Gitlab', SCHOOL],
    ['a Gitlab Classmoji has never heard of', 'https://gitlab.evil.example'],
    ['a subdomain of gitlab.classmoji.io', 'https://evil.gitlab.classmoji.io'],
    ['a host that only starts with it', 'https://gitlab.classmoji.io.evil.example'],
  ])('ignores an event whose project is on %s, starting nothing', async (_label, host) => {
    await expect(
      handleGitlabEvent('gitlab-classmoji', 'Push Hook', pushEvent(host), RECEIVED_AT)
    ).resolves.toBe(false);
    await expect(
      handleGitlabEvent('gitlab-classmoji', 'Issue Hook', issueEvent(host, 'close'), RECEIVED_AT)
    ).resolves.toBe(false);

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('ignores its events while the instance is pending approval', async () => {
    instances[CLASSMOJI] = { id: CLASSMOJI_INSTANCE, approved_at: null, disabled_at: null };

    await expect(
      handleGitlabEvent('gitlab-classmoji', 'Push Hook', pushEvent(CLASSMOJI), RECEIVED_AT)
    ).resolves.toBe(false);
    await expect(
      handleGitlabEvent(
        'gitlab-classmoji',
        'Issue Hook',
        issueEvent(CLASSMOJI, 'close'),
        RECEIVED_AT
      )
    ).resolves.toBe(false);

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('ignores its events when no instance row exists for gitlab.classmoji.io', async () => {
    delete instances[CLASSMOJI];

    await expect(
      handleGitlabEvent('gitlab-classmoji', 'Push Hook', pushEvent(CLASSMOJI), RECEIVED_AT)
    ).resolves.toBe(false);

    // Never falls back to the default instance's (unscoped) ids.
    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('accepts nothing when the DEFAULT Gitlab is itself gitlab.classmoji.io', async () => {
    // The default endpoint serves it then; this one has no Gitlab of its own,
    // and must not become a second door onto the default instance's ids.
    process.env.GITLAB_URL = CLASSMOJI;

    for (const host of [CLASSMOJI, GITLAB_COM, SCHOOL]) {
      await expect(
        handleGitlabEvent('gitlab-classmoji', 'Push Hook', pushEvent(host), RECEIVED_AT)
      ).resolves.toBe(false);
      await expect(
        handleGitlabEvent('gitlab-classmoji', 'Issue Hook', issueEvent(host, 'close'), RECEIVED_AT)
      ).resolves.toBe(false);
    }
    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);

    // ...while the default endpoint takes them, unscoped.
    await expect(
      handleGitlabEvent('gitlab', 'Push Hook', pushEvent(CLASSMOJI), RECEIVED_AT)
    ).resolves.toBe(true);
    expect(gitRepoFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { provider_provider_id: { provider: 'GITLAB', provider_id: '77' } },
      })
    );
  });
});

describe('an event no endpoint of ours can vouch for', () => {
  it.each([
    ['an unknown endpoint id', 'gitlab-school'],
    ['another provider’s endpoint', 'github'],
    ['an endpoint id Classmoji no longer declares', 'autograde'],
    ['an empty endpoint id', ''],
    ['no endpoint id', undefined],
    ['a null endpoint id', null],
    ['an endpoint id that differs only by case', 'GitLab'],
  ])('is ignored on %s, whichever Gitlab it names', async (_label, endpointId) => {
    for (const host of [GITLAB_COM, CLASSMOJI, SCHOOL]) {
      await expect(
        handleGitlabEvent(endpointId, 'Push Hook', pushEvent(host), RECEIVED_AT)
      ).resolves.toBe(false);
      await expect(
        handleGitlabEvent(endpointId, 'Issue Hook', issueEvent(host, 'close'), RECEIVED_AT)
      ).resolves.toBe(false);
    }

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it.each([
    ['no project', (e: Record<string, unknown>) => delete e.project],
    [
      'a project with no web_url',
      (e: { project: Record<string, unknown> }) => delete e.project.web_url,
    ],
    [
      'a web_url that is not a URL',
      (e: { project: Record<string, unknown> }) => (e.project.web_url = 'gitlab.com/x'),
    ],
    ['an empty web_url', (e: { project: Record<string, unknown> }) => (e.project.web_url = '')],
    [
      'a web_url that is not a string',
      (e: { project: Record<string, unknown> }) => (e.project.web_url = { origin: GITLAB_COM }),
    ],
  ])('is ignored when the payload has %s', async (_label, mutate) => {
    for (const endpointId of ['gitlab', 'gitlab-classmoji']) {
      const event = pushEvent(GITLAB_COM);
      (mutate as (e: unknown) => unknown)(event);
      await expect(handleGitlabEvent(endpointId, 'Push Hook', event, RECEIVED_AT)).resolves.toBe(
        false
      );
    }

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it.each([[null], [undefined], ['push'], [42], [[]]])(
    'is ignored, without throwing, when the body is %j',
    async body => {
      await expect(handleGitlabEvent('gitlab', 'Push Hook', body, RECEIVED_AT)).resolves.toBe(
        false
      );
      expect(nothingStarted()).toBe(true);
    }
  );
});

describe('instanceForEndpoint', () => {
  it('is null for the default instance and the instance id for gitlab.classmoji.io', async () => {
    await expect(instanceForEndpoint('gitlab', `${GITLAB_COM}/a/b`)).resolves.toBeNull();
    await expect(instanceForEndpoint('gitlab-classmoji', `${CLASSMOJI}/a/b`)).resolves.toBe(
      CLASSMOJI_INSTANCE
    );
  });

  it('is undefined (ignore) for a mismatch, never null (the default instance)', async () => {
    await expect(instanceForEndpoint('gitlab', `${CLASSMOJI}/a/b`)).resolves.toBeUndefined();
    await expect(
      instanceForEndpoint('gitlab-classmoji', `${GITLAB_COM}/a/b`)
    ).resolves.toBeUndefined();
    await expect(instanceForEndpoint('gitlab-classmoji', `${SCHOOL}/a/b`)).resolves.toBeUndefined();
    await expect(instanceForEndpoint('gitlab', undefined)).resolves.toBeUndefined();
    await expect(instanceForEndpoint(undefined, `${GITLAB_COM}/a/b`)).resolves.toBeUndefined();
  });

  it('still accepts a disabled instance’s events: its classrooms keep working', async () => {
    instances[CLASSMOJI] = {
      id: CLASSMOJI_INSTANCE,
      approved_at: new Date('2026-01-01'),
      disabled_at: new Date('2026-06-01'),
    };

    await expect(instanceForEndpoint('gitlab-classmoji', `${CLASSMOJI}/a/b`)).resolves.toBe(
      CLASSMOJI_INSTANCE
    );
  });
});

describe('a push', () => {
  const send = (event: Record<string, unknown>, receivedAt: Date = RECEIVED_AT) =>
    handleGitlabEvent('gitlab', 'Push Hook', event, receivedAt);

  it('to a student project’s default branch is a submission, timed at receivedAt', async () => {
    await send(pushEvent(GITLAB_COM));

    // Gitlab's payload has no server push time: the task looks the push up by
    // its commit and falls back to this, the time the delivery was taken in.
    expect(pushHandler).toHaveBeenCalledTimes(1);
    expect(pushHandler).toHaveBeenCalledWith(
      { gitRepoId: 'gitrepo-1', pushedAt: RECEIVED_AT.toISOString(), sha: HEAD },
      // One submission update per student repo at a time, in delivery order.
      { concurrencyKey: 'gitrepo-1' }
    );
    expect(classroomFindFirst).not.toHaveBeenCalled();
    expect(contentAssetsSync).not.toHaveBeenCalled();
  });

  it('never takes its time from the commits (the author’s clock)', async () => {
    const event = pushEvent(GITLAB_COM, {
      commits: [
        {
          timestamp: '2020-01-01T00:00:00Z',
          author: { email: 'ada@school.edu' },
          modified: ['main.py'],
        },
      ],
    });

    await send(event);

    const [payload] = pushHandler.mock.calls[0] as [{ pushedAt: string }];
    expect(payload.pushedAt).toBe(RECEIVED_AT.toISOString());
  });

  it('falls back to now when the caller gives no receivedAt', async () => {
    const before = Date.now();

    await handleGitlabEvent('gitlab', 'Push Hook', pushEvent(GITLAB_COM));

    const [payload] = pushHandler.mock.calls[0] as [{ pushedAt: string }];
    const recorded = new Date(payload.pushedAt).getTime();
    expect(recorded).toBeGreaterThanOrEqual(before);
    expect(recorded).toBeLessThanOrEqual(Date.now());
  });

  it('to another branch is ignored without a lookup', async () => {
    await expect(send(pushEvent(GITLAB_COM, { ref: 'refs/heads/feature' }))).resolves.toBe(true);

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('with no project id or default branch is ignored', async () => {
    const noId = pushEvent(GITLAB_COM);
    delete (noId.project as Record<string, unknown>).id;
    const noBranch = pushEvent(GITLAB_COM);
    delete (noBranch.project as Record<string, unknown>).default_branch;

    await send(noId);
    await send(noBranch);

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('that deletes the branch is not a submission', async () => {
    classroomFindFirst.mockResolvedValue(null);

    await send(pushEvent(GITLAB_COM, { after: '0'.repeat(40), commits: [] }));
    await send(pushEvent(GITLAB_COM, { after: undefined, commits: [] }));

    expect(gitRepoFindUnique).not.toHaveBeenCalled();
    expect(pushHandler).not.toHaveBeenCalled();
  });

  it('made only of Classmoji’s own commits (the CI file) is not a submission', async () => {
    classroomFindFirst.mockResolvedValue(null);

    await send(
      pushEvent(GITLAB_COM, {
        commits: [
          { author: { email: CLASSMOJI_BOT_EMAIL }, added: ['.gitlab-ci.yml'] },
          { author: { email: CLASSMOJI_BOT_EMAIL }, modified: ['.gitlab-ci.yml'] },
        ],
      })
    );

    expect(gitRepoFindUnique).not.toHaveBeenCalled();
    expect(pushHandler).not.toHaveBeenCalled();
  });

  it('mixing Classmoji’s commits with a student’s IS a submission', async () => {
    await send(
      pushEvent(GITLAB_COM, {
        commits: [
          { author: { email: CLASSMOJI_BOT_EMAIL }, added: ['.gitlab-ci.yml'] },
          { author: { email: 'ada@school.edu' }, modified: ['main.py'] },
        ],
      })
    );

    expect(pushHandler).toHaveBeenCalledTimes(1);
  });

  it('with an empty commit list (more than Gitlab lists) IS a submission', async () => {
    await send(pushEvent(GITLAB_COM, { commits: [] }));
    await send(pushEvent(GITLAB_COM, { commits: undefined }));

    expect(pushHandler).toHaveBeenCalledTimes(2);
  });

  describe('to a project that is no student repo', () => {
    beforeEach(() => {
      gitRepoFindUnique.mockResolvedValue(null);
    });

    it('refreshes the assets of the classroom whose content project it is', async () => {
      const event = pushEvent(GITLAB_COM);
      event.project.path_with_namespace = 'school/cs1/content-cs1';

      await send(event);

      expect(classroomFindFirst).toHaveBeenCalledWith({
        where: {
          content_repo: 'content-cs1',
          git_organization: { provider: 'GITLAB', gitlab_instance_id: null },
          OR: [{ git_namespace: 'school/cs1' }, { git_organization: { login: 'school/cs1' } }],
        },
        select: { id: true },
      });
      expect(contentAssetsSync).toHaveBeenCalledTimes(1);
      expect(contentAssetsSync).toHaveBeenCalledWith(
        { classroomId: 'classroom-1', reason: 'push', before: 'a'.repeat(40), after: HEAD },
        { concurrencyKey: 'classroom-1' }
      );
      expect(pushHandler).not.toHaveBeenCalled();
    });

    it('starts nothing when no classroom claims it', async () => {
      classroomFindFirst.mockResolvedValue(null);

      await expect(send(pushEvent(GITLAB_COM))).resolves.toBe(true);

      expect(nothingStarted()).toBe(true);
    });

    it('starts nothing for a project with no namespace in its path', async () => {
      const event = pushEvent(GITLAB_COM);
      event.project.path_with_namespace = 'content-cs1';
      const noPath = pushEvent(GITLAB_COM);
      delete (noPath.project as Record<string, unknown>).path_with_namespace;

      await send(event);
      await send(noPath);

      expect(classroomFindFirst).not.toHaveBeenCalled();
      expect(nothingStarted()).toBe(true);
    });

    it('still syncs the content project on a branch deletion', async () => {
      await send(pushEvent(GITLAB_COM, { after: '0'.repeat(40), commits: [] }));

      expect(contentAssetsSync).toHaveBeenCalledTimes(1);
    });
  });
});

describe('an issue event', () => {
  const send = (event: Record<string, unknown>) =>
    handleGitlabEvent('gitlab', 'Issue Hook', event, RECEIVED_AT);

  it('closing a tracked issue submits it, with Gitlab’s close time as ISO', async () => {
    await send(issueEvent(GITLAB_COM, 'close'));

    expect(assignmentFindUnique).toHaveBeenCalledWith({
      where: { provider_provider_id: { provider: 'GITLAB', provider_id: '501' } },
      select: { id: true },
    });
    expect(closedHandler).toHaveBeenCalledTimes(1);
    expect(closedHandler).toHaveBeenCalledWith({
      provider: 'GITLAB',
      issue: { id: '501', closed_at: '2026-09-26T02:10:04.000Z' },
    });
    expect(reopenedHandler).not.toHaveBeenCalled();
  });

  it('reads a close time already in ISO form', async () => {
    await send(issueEvent(GITLAB_COM, 'close', { closed_at: '2026-09-26T02:10:04Z' }));

    expect(closedHandler.mock.calls[0][0].issue.closed_at).toBe('2026-09-26T02:10:04.000Z');
  });

  it('falls back to now when the close carries no usable time', async () => {
    const before = Date.now();

    await send(issueEvent(GITLAB_COM, 'close', { closed_at: null }));
    await send(issueEvent(GITLAB_COM, 'close', { closed_at: 'soon' }));

    for (const [payload] of closedHandler.mock.calls) {
      const at = new Date(payload.issue.closed_at).getTime();
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(Date.now());
    }
    expect(closedHandler).toHaveBeenCalledTimes(2);
  });

  it('reopening a tracked issue un-submits it', async () => {
    await send(issueEvent(GITLAB_COM, 'reopen'));

    expect(reopenedHandler).toHaveBeenCalledTimes(1);
    expect(reopenedHandler).toHaveBeenCalledWith({
      provider: 'GITLAB',
      issue: { id: '501', closed_at: null },
    });
    expect(closedHandler).not.toHaveBeenCalled();
  });

  it('for an issue no assignment submits through starts nothing', async () => {
    assignmentFindUnique.mockResolvedValue(null);

    await expect(send(issueEvent(GITLAB_COM, 'close'))).resolves.toBe(true);
    await send(issueEvent(GITLAB_COM, 'reopen'));

    expect(nothingStarted()).toBe(true);
  });

  it.each([['open'], ['update'], [undefined]])(
    'with action %j starts nothing, without a lookup',
    async action => {
      await send(issueEvent(GITLAB_COM, action as string));

      expect(nothingStarted()).toBe(true);
      expect(assignmentFindUnique).not.toHaveBeenCalled();
    }
  );

  it('with no issue id starts nothing', async () => {
    await send(issueEvent(GITLAB_COM, 'close', { id: undefined }));

    expect(nothingStarted()).toBe(true);
    expect(assignmentFindUnique).not.toHaveBeenCalled();
  });
});

describe('other events', () => {
  it.each([['Merge Request Hook'], ['Tag Push Hook'], ['push hook'], [''], [null], [undefined]])(
    'event %j on an accepted project starts nothing',
    async event => {
      await expect(
        handleGitlabEvent('gitlab', event, pushEvent(GITLAB_COM), RECEIVED_AT)
      ).resolves.toBe(true);

      expect(nothingStarted()).toBe(true);
      expect(nothingLookedUp()).toBe(true);
    }
  );

  it('a push body under Issue Hook is not handled as a push (the header decides)', async () => {
    await handleGitlabEvent('gitlab', 'Issue Hook', pushEvent(GITLAB_COM), RECEIVED_AT);

    expect(pushHandler).not.toHaveBeenCalled();
    expect(gitRepoFindUnique).not.toHaveBeenCalled();
  });
});

describe('a stored delivery from a school’s own Gitlab (handleGitlabInstanceEvent)', () => {
  it('takes a push about its own project, with the project id scoped by the instance id', async () => {
    await expect(
      handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', pushEvent(SCHOOL), RECEIVED_AT)
    ).resolves.toBe(true);

    expect(instanceFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { host: SCHOOL } })
    );
    expect(gitRepoFindUnique).toHaveBeenCalledWith({
      where: {
        provider_provider_id: { provider: 'GITLAB', provider_id: `${SCHOOL_INSTANCE}:77` },
      },
      select: { id: true },
    });
    // Timed at when the web app stored the delivery, not when the run started.
    expect(pushHandler).toHaveBeenCalledExactlyOnceWith(
      { gitRepoId: 'gitrepo-1', pushedAt: RECEIVED_AT.toISOString(), sha: HEAD },
      { concurrencyKey: 'gitrepo-1' }
    );
  });

  it('takes an issue close about its own project, the issue id scoped by the instance id', async () => {
    await expect(
      handleGitlabInstanceEvent(
        SCHOOL_INSTANCE,
        'Issue Hook',
        issueEvent(SCHOOL, 'close'),
        RECEIVED_AT
      )
    ).resolves.toBe(true);

    const scoped = `${SCHOOL_INSTANCE}:501`;
    expect(assignmentFindUnique).toHaveBeenCalledWith({
      where: { provider_provider_id: { provider: 'GITLAB', provider_id: scoped } },
      select: { id: true },
    });
    expect(closedHandler).toHaveBeenCalledExactlyOnceWith({
      provider: 'GITLAB',
      issue: { id: scoped, closed_at: '2026-09-26T02:10:04.000Z' },
    });
  });

  it('takes an issue reopen about its own project', async () => {
    await handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Issue Hook', issueEvent(SCHOOL, 'reopen'));

    expect(reopenedHandler).toHaveBeenCalledExactlyOnceWith({
      provider: 'GITLAB',
      issue: { id: `${SCHOOL_INSTANCE}:501`, closed_at: null },
    });
    expect(closedHandler).not.toHaveBeenCalled();
  });

  it('matches the project host whatever its case, path or trailing slash', async () => {
    const event = pushEvent(SCHOOL);
    event.project.web_url = 'https://GitLab.School.edu/school/cs1/projects/lab-1-ada/';

    await expect(
      handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', event, RECEIVED_AT)
    ).resolves.toBe(true);
    expect(pushHandler).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['gitlab.com (the default instance)', GITLAB_COM],
    ['gitlab.classmoji.io (another approved Gitlab)', CLASSMOJI],
    ['a Gitlab Classmoji has never heard of', 'https://gitlab.evil.example'],
    ['a subdomain of its own host', 'https://evil.gitlab.school.edu'],
    ['a host that only starts with its own', 'https://gitlab.school.edu.evil.example'],
    ['its own host on another port', 'https://gitlab.school.edu:8443'],
    ['its own host over plain http', 'http://gitlab.school.edu'],
  ])('ignores an event whose project is on %s, starting nothing', async (_label, host) => {
    await expect(
      handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', pushEvent(host), RECEIVED_AT)
    ).resolves.toBe(false);
    await expect(
      handleGitlabInstanceEvent(
        SCHOOL_INSTANCE,
        'Issue Hook',
        issueEvent(host, 'close'),
        RECEIVED_AT
      )
    ).resolves.toBe(false);

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('one school’s credentials do not speak for another approved Gitlab, either way', async () => {
    await expect(
      handleGitlabInstanceEvent(CLASSMOJI_INSTANCE, 'Push Hook', pushEvent(SCHOOL), RECEIVED_AT)
    ).resolves.toBe(false);
    await expect(
      handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', pushEvent(CLASSMOJI), RECEIVED_AT)
    ).resolves.toBe(false);

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('ignores a delivery for an instance id that is no instance', async () => {
    await expect(
      handleGitlabInstanceEvent('inst-gone', 'Push Hook', pushEvent(SCHOOL), RECEIVED_AT)
    ).resolves.toBe(false);
    expect(nothingStarted()).toBe(true);
  });

  it('ignores its events while the instance is pending approval', async () => {
    instances[SCHOOL] = { id: SCHOOL_INSTANCE, approved_at: null, disabled_at: null };

    await expect(
      handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', pushEvent(SCHOOL), RECEIVED_AT)
    ).resolves.toBe(false);

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('ignores its events once the instance row is gone', async () => {
    delete instances[SCHOOL];

    await expect(
      handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', pushEvent(SCHOOL), RECEIVED_AT)
    ).resolves.toBe(false);

    // Never falls back to the default instance's (unscoped) ids.
    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('ignores a delivery stored before the instance was disabled', async () => {
    instances[SCHOOL] = {
      id: SCHOOL_INSTANCE,
      approved_at: new Date('2026-01-01'),
      disabled_at: new Date('2026-06-01'),
    };

    await expect(
      handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', pushEvent(SCHOOL), RECEIVED_AT)
    ).resolves.toBe(false);
    await expect(
      handleGitlabInstanceEvent(
        SCHOOL_INSTANCE,
        'Issue Hook',
        issueEvent(SCHOOL, 'close'),
        RECEIVED_AT
      )
    ).resolves.toBe(false);

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it('takes its deliveries again once the instance is enabled again', async () => {
    instances[SCHOOL].disabled_at = new Date('2026-06-01');
    await handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', pushEvent(SCHOOL), RECEIVED_AT);
    expect(nothingStarted()).toBe(true);

    instances[SCHOOL].disabled_at = null;
    await expect(
      handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', pushEvent(SCHOOL), RECEIVED_AT)
    ).resolves.toBe(true);
    expect(pushHandler).toHaveBeenCalledTimes(1);
  });

  describe('from what the web app stores of a delivery (its projection, not Gitlab’s body)', () => {
    // Exactly what `POST /api/webhooks/gitlab/:webhookId` stores of a full
    // push and issue hook (pinned in the route's own test): no commit message
    // or id, no name of who pushed, no issue title or description.
    const storedPush = (over: Record<string, unknown> = {}) => ({
      object_kind: 'push',
      ref: 'refs/heads/main',
      before: '0'.repeat(40),
      after: 'a'.repeat(40),
      total_commits_count: 1,
      commits: [
        {
          added: ['src/new.ts'],
          modified: ['README.md'],
          removed: [],
          author: { email: 'alice@school.test' },
        },
      ],
      project: {
        id: 7,
        default_branch: 'main',
        path_with_namespace: 'cs10/hw1-alice',
        web_url: `${SCHOOL}/cs10/hw1-alice`,
      },
      object_attributes: { closed_at: null },
      ...over,
    });
    const storedIssue = (action: string, closedAt: string | null) => ({
      object_kind: 'issue',
      commits: [],
      project: {
        id: 7,
        default_branch: 'main',
        path_with_namespace: 'cs10/hw1-alice',
        web_url: `${SCHOOL}/cs10/hw1-alice`,
      },
      object_attributes: { id: 301, action, closed_at: closedAt },
    });

    it('starts the push handler for the student repo, at the pushed commit', async () => {
      await expect(
        handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', storedPush(), RECEIVED_AT)
      ).resolves.toBe(true);

      expect(gitRepoFindUnique).toHaveBeenCalledWith({
        where: {
          provider_provider_id: { provider: 'GITLAB', provider_id: `${SCHOOL_INSTANCE}:7` },
        },
        select: { id: true },
      });
      expect(pushHandler).toHaveBeenCalledExactlyOnceWith(
        { gitRepoId: 'gitrepo-1', pushedAt: RECEIVED_AT.toISOString(), sha: 'a'.repeat(40) },
        { concurrencyKey: 'gitrepo-1' }
      );
    });

    it('still tells Classmoji’s own commits from a student’s by the author email it kept', async () => {
      const own = storedPush({
        commits: [
          {
            added: [],
            modified: ['.gitlab-ci.yml'],
            removed: [],
            author: { email: CLASSMOJI_BOT_EMAIL },
          },
        ],
      });
      gitRepoFindUnique.mockResolvedValue(null);
      classroomFindFirst.mockResolvedValue(null);

      await expect(
        handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', own, RECEIVED_AT)
      ).resolves.toBe(true);

      expect(pushHandler).not.toHaveBeenCalled();
      // Not even looked up as a student repo.
      expect(gitRepoFindUnique).not.toHaveBeenCalled();
    });

    it('still ignores a push to another branch, and a deleted branch', async () => {
      gitRepoFindUnique.mockResolvedValue({ id: 'gitrepo-1' });
      classroomFindFirst.mockResolvedValue(null);

      await handleGitlabInstanceEvent(
        SCHOOL_INSTANCE,
        'Push Hook',
        storedPush({ ref: 'refs/heads/dev' }),
        RECEIVED_AT
      );
      await handleGitlabInstanceEvent(
        SCHOOL_INSTANCE,
        'Push Hook',
        storedPush({ after: '0'.repeat(40) }),
        RECEIVED_AT
      );

      expect(pushHandler).not.toHaveBeenCalled();
    });

    it('starts the content sync for a push to a classroom’s content project', async () => {
      gitRepoFindUnique.mockResolvedValue(null);

      await handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', storedPush(), RECEIVED_AT);

      expect(classroomFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            content_repo: 'hw1-alice',
            git_organization: { provider: 'GITLAB', gitlab_instance_id: SCHOOL_INSTANCE },
          }),
        })
      );
      expect(contentAssetsSync).toHaveBeenCalledExactlyOnceWith(
        {
          classroomId: 'classroom-1',
          reason: 'push',
          before: '0'.repeat(40),
          after: 'a'.repeat(40),
        },
        { concurrencyKey: 'classroom-1' }
      );
    });

    it('submits on an issue close, at the closing time it kept', async () => {
      await expect(
        handleGitlabInstanceEvent(
          SCHOOL_INSTANCE,
          'Issue Hook',
          storedIssue('close', '2026-01-01 00:00:00 UTC'),
          RECEIVED_AT
        )
      ).resolves.toBe(true);

      expect(closedHandler).toHaveBeenCalledExactlyOnceWith({
        provider: 'GITLAB',
        issue: { id: `${SCHOOL_INSTANCE}:301`, closed_at: '2026-01-01T00:00:00.000Z' },
      });
    });

    it('un-submits on an issue reopen', async () => {
      await handleGitlabInstanceEvent(
        SCHOOL_INSTANCE,
        'Issue Hook',
        storedIssue('reopen', null),
        RECEIVED_AT
      );

      expect(reopenedHandler).toHaveBeenCalledExactlyOnceWith({
        provider: 'GITLAB',
        issue: { id: `${SCHOOL_INSTANCE}:301`, closed_at: null },
      });
    });

    it('starts nothing from a stored push that kept no usable field', async () => {
      // What is stored of a body whose fields had the wrong types.
      const empty = {
        object_kind: 'push',
        commits: [],
        project: { web_url: `${SCHOOL}/cs10/hw1-alice` },
        object_attributes: { closed_at: null },
      };

      await expect(
        handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', empty, RECEIVED_AT)
      ).resolves.toBe(true);
      expect(nothingStarted()).toBe(true);
      expect(nothingLookedUp()).toBe(true);
    });
  });

  it('is no second door onto the default instance’s ids when the default Gitlab is that host', async () => {
    // A leftover instance row for the host the default instance now serves.
    process.env.GITLAB_URL = SCHOOL;

    await expect(
      handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', pushEvent(SCHOOL), RECEIVED_AT)
    ).resolves.toBe(false);

    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it.each([
    ['no project', { project: undefined }],
    ['a project with no web_url', { project: { id: 77, default_branch: 'main' } }],
    ['a web_url that is not a URL', { project: { id: 77, web_url: 'not a url' } }],
    [
      'a web_url that is not http(s)',
      { project: { id: 77, web_url: 'ftp://gitlab.school.edu/a' } },
    ],
  ])('ignores a body with %s', async (_label, overrides) => {
    await expect(
      handleGitlabInstanceEvent(
        SCHOOL_INSTANCE,
        'Push Hook',
        pushEvent(SCHOOL, overrides),
        RECEIVED_AT
      )
    ).resolves.toBe(false);
    expect(nothingStarted()).toBe(true);
    expect(nothingLookedUp()).toBe(true);
  });

  it.each([[null], [undefined], ['push'], [42], [[]]])(
    'ignores a body that is %j, without throwing',
    async body => {
      await expect(
        handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', body, RECEIVED_AT)
      ).resolves.toBe(false);
      expect(nothingStarted()).toBe(true);
    }
  );

  it.each([['Merge Request Hook'], ['Tag Push Hook'], ['push hook'], [''], [null], [undefined]])(
    'event %j about its own project starts nothing',
    async event => {
      await expect(
        handleGitlabInstanceEvent(SCHOOL_INSTANCE, event, pushEvent(SCHOOL), RECEIVED_AT)
      ).resolves.toBe(true);

      expect(nothingStarted()).toBe(true);
      expect(nothingLookedUp()).toBe(true);
    }
  );

  it('falls back to now for a push when the caller gives no receivedAt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-02T08:00:00.000Z'));
    try {
      await handleGitlabInstanceEvent(SCHOOL_INSTANCE, 'Push Hook', pushEvent(SCHOOL));
    } finally {
      vi.useRealTimers();
    }

    expect(pushHandler).toHaveBeenCalledWith(
      expect.objectContaining({ pushedAt: '2026-09-02T08:00:00.000Z' }),
      expect.anything()
    );
  });
});
