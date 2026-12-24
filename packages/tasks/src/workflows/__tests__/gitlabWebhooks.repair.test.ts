/**
 * The webhook repair points each Gitlab classroom's projects at the address
 * of ITS OWN Gitlab, with that Gitlab's own token: the hosted Trigger.dev
 * endpoint for the default instance and for gitlab.classmoji.io, and the web
 * app's receiver (`WEBAPP_URL/api/webhooks/gitlab/<webhook_id>`) for a
 * school's own Gitlab, whose hooks also get that Gitlab's signing token.
 *
 * An address checks one Gitlab's credentials and accepts only its projects,
 * so a hook registered with another Gitlab's URL or token would deliver
 * events that are refused or ignored. A classroom whose Gitlab has no address
 * configured is left alone.
 *
 * The repair is also what turns signatures on for a school's Gitlab: only a
 * run over every classroom, on a Gitlab that signs and has delivered signed,
 * with no failure there (a hook that could not be written because its project
 * was not found counts as one, like any other).
 *
 * `gitlabInstance.webhookTarget`, `webhookSecret` and
 * `requireWebhookSignatures` run for real, over a faked `gitlab_instances`
 * table.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  classroomFindMany: vi.fn(),
  classroomCount: vi.fn(),
  instanceFindUnique: vi.fn(),
  instanceUpdateMany: vi.fn(),
  ensureProjectPushHook: vi.fn(),
  signsWebhooks: vi.fn(),
  getGitProvider: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  schedules: { task: (config: unknown) => config },
  tasks: { trigger: vi.fn() },
  logger: {
    info: vi.fn(),
    warn: (...a: unknown[]) => mocks.warn(...a),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('@classmoji/database', () => {
  const prisma = () => ({
    classroom: {
      findMany: (...a: unknown[]) => mocks.classroomFindMany(...a),
      count: (...a: unknown[]) => mocks.classroomCount(...a),
    },
    gitLabInstance: {
      findUnique: (...a: unknown[]) => mocks.instanceFindUnique(...a),
      updateMany: (...a: unknown[]) => mocks.instanceUpdateMany(...a),
    },
  });
  return { default: prisma, getPrisma: prisma };
});

vi.mock('@classmoji/services', async () => {
  const gitlabInstance = await vi.importActual<
    typeof import('../../../../services/src/classmoji/gitlabInstance.service.ts')
  >('../../../../services/src/classmoji/gitlabInstance.service.ts');
  return {
    ClassmojiService: { gitlabInstance },
    getGitProvider: (...a: unknown[]) => mocks.getGitProvider(...a),
  };
});

const { repairGitlabWebhooksTask, repairGitlabWebhooksNightly } =
  await import('../gitlabWebhooks.ts');
const { webhookSecret, decryptSecret } =
  await import('../../../../services/src/classmoji/gitlabInstance.service.ts');

type Result = {
  classrooms: number;
  projects: number;
  created: number;
  updated: number;
  failed: number;
  skipped: number;
};
const nightly = () =>
  (repairGitlabWebhooksNightly as unknown as { run: () => Promise<Result> }).run();
const one = (classroomId: string) =>
  (
    repairGitlabWebhooksTask as unknown as {
      run: (payload: { classroomId: string }) => Promise<Result>;
    }
  ).run({ classroomId });

const DEFAULT_URL = 'https://hooks.trigger.example/webhooks/gitlab';
const CLASSMOJI_URL = 'https://hooks.trigger.example/webhooks/gitlab-classmoji';
const WEBAPP_URL = 'https://app.classmoji.example';
const CLASSMOJI_INSTANCE = 'inst-classmoji';
const SCHOOL_INSTANCE = 'inst-school';
const OTHER_SCHOOL_INSTANCE = 'inst-other-school';
const HOSTS: Record<string, string> = {
  [CLASSMOJI_INSTANCE]: 'https://gitlab.classmoji.io',
  [SCHOOL_INSTANCE]: 'https://gitlab.school.edu',
  [OTHER_SCHOOL_INSTANCE]: 'https://git.other.edu',
};

interface InstanceRow {
  id: string;
  host: string;
  webhook_id: string | null;
  webhook_signing_token: string | null;
  webhook_signed_delivery_at: Date | null;
  webhook_signatures_required_at: Date | null;
}
/** The faked `gitlab_instances` table, by id. */
let instances: Record<string, InstanceRow>;
/** How many classrooms with no class subgroup (`git_namespace` null) each Gitlab has. */
let unwalked: Record<string, number>;

/** What the receiver of `instanceId` was created with: its URL and signing token. */
const receiver = (instanceId: string) => {
  const row = instances[instanceId];
  if (!row.webhook_id || !row.webhook_signing_token) throw new Error('no receiver was made');
  return {
    url: `${WEBAPP_URL}/api/webhooks/gitlab/${row.webhook_id}`,
    signingToken: decryptSecret(row.webhook_signing_token),
  };
};

const classroom = (
  slug: string,
  instanceId: string | null,
  repos: string[],
  contentRepo: string | null = `content-${slug}`
) => ({
  id: `id-${slug}`,
  slug,
  git_namespace: `school/${slug}`,
  content_repo: contentRepo,
  git_organization: { provider: 'GITLAB', gitlab_instance_id: instanceId, login: 'school' },
  git_repos: repos.map(name => ({ name })),
});

const ON_DEFAULT = classroom('cs1', null, ['lab-1-ada', 'lab-1-grace']);
const ON_CLASSMOJI = classroom('cs2', CLASSMOJI_INSTANCE, ['lab-1-alan']);
const ON_SCHOOL = classroom('cs3', SCHOOL_INSTANCE, ['lab-1-edsger', 'lab-1-barbara']);

/** Every `ensureProjectPushHook` call as `group/project → [url, token, signing token]`. */
const hooks = () =>
  Object.fromEntries(
    mocks.ensureProjectPushHook.mock.calls.map(([group, project, url, token, signingToken]) => [
      `${group}/${project}`,
      [url, token, signingToken],
    ])
  );

const ENV_KEYS = [
  'GITLAB_URL',
  'GITLAB_ISSUER',
  'GITLAB_WEBHOOK_URL',
  'GITLAB_CLASSMOJI_WEBHOOK_URL',
  'GITLAB_WEBHOOK_SECRET',
  'WEBAPP_URL',
] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.GITLAB_WEBHOOK_URL = DEFAULT_URL;
  process.env.GITLAB_CLASSMOJI_WEBHOOK_URL = CLASSMOJI_URL;
  process.env.GITLAB_WEBHOOK_SECRET = 'root-secret';
  process.env.WEBAPP_URL = `${WEBAPP_URL}/`;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.classroomFindMany.mockResolvedValue([ON_DEFAULT, ON_CLASSMOJI, ON_SCHOOL]);
  // Classrooms without a class subgroup, by Gitlab: none.
  unwalked = {};
  mocks.classroomCount.mockImplementation(
    async ({ where }: { where: { git_organization: { gitlab_instance_id: string } } }) =>
      unwalked[where.git_organization.gitlab_instance_id] ?? 0
  );
  instances = Object.fromEntries(
    Object.entries(HOSTS).map(([id, host]) => [
      id,
      {
        id,
        host,
        webhook_id: null,
        webhook_signing_token: null,
        // Each has delivered with a valid signature before.
        webhook_signed_delivery_at: new Date('2026-10-01T00:00:00.000Z'),
        webhook_signatures_required_at: null,
      },
    ])
  );
  mocks.instanceFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    instances[where.id] ? { ...instances[where.id] } : null
  );
  // `where` is the id plus columns that must still be null, or (`{ not: null }`) set.
  mocks.instanceUpdateMany.mockImplementation(
    async ({ where, data }: { where: Record<string, unknown>; data: Partial<InstanceRow> }) => {
      const row = instances[where.id as string];
      const matches =
        row &&
        Object.entries(where).every(([key, value]) => {
          const held = row[key as keyof InstanceRow];
          if (value && typeof value === 'object' && 'not' in value) return held !== value.not;
          return held === value;
        });
      if (!matches) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }
  );
  mocks.ensureProjectPushHook.mockResolvedValue('updated');
  mocks.signsWebhooks.mockResolvedValue(true);
  mocks.getGitProvider.mockReturnValue({
    ensureProjectPushHook: (...a: unknown[]) => mocks.ensureProjectPushHook(...a),
    signsWebhooks: (...a: unknown[]) => mocks.signsWebhooks(...a),
  });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('each classroom is repaired against its own Gitlab’s address', () => {
  it('gives the default and the gitlab.classmoji.io classrooms each their own URL and token, and no signing token', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_DEFAULT, ON_CLASSMOJI]);

    await nightly();

    const defaultToken = webhookSecret(null);
    const classmojiToken = webhookSecret(CLASSMOJI_INSTANCE);
    expect(defaultToken).toBeTruthy();
    expect(classmojiToken).toBeTruthy();
    expect(classmojiToken).not.toBe(defaultToken);
    // Never the root secret itself, on any project.
    expect(JSON.stringify(mocks.ensureProjectPushHook.mock.calls)).not.toContain('root-secret');

    expect(hooks()).toEqual({
      // Student projects under the class subgroup's `projects`, the content
      // project at the class subgroup's root.
      // A Trigger.dev endpoint checks the token only.
      'school/cs1/projects/lab-1-ada': [DEFAULT_URL, defaultToken, null],
      'school/cs1/projects/lab-1-grace': [DEFAULT_URL, defaultToken, null],
      'school/cs1/content-cs1': [DEFAULT_URL, defaultToken, null],
      'school/cs2/projects/lab-1-alan': [CLASSMOJI_URL, classmojiToken, null],
      'school/cs2/content-cs2': [CLASSMOJI_URL, classmojiToken, null],
    });
    // Neither gets a receiver on the web app.
    expect(mocks.instanceUpdateMany).not.toHaveBeenCalled();
  });

  it('points a school Gitlab’s projects at its own receiver on the web app, with its token and signing token', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL]);

    const result = await nightly();

    const { url, signingToken } = receiver(SCHOOL_INSTANCE);
    expect(url).toMatch(/^https:\/\/app\.classmoji\.example\/api\/webhooks\/gitlab\/[0-9a-f]{32}$/);
    expect(signingToken).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    const token = webhookSecret(SCHOOL_INSTANCE);
    expect(token).not.toBe(webhookSecret(null));
    expect(hooks()).toEqual({
      'school/cs3/projects/lab-1-edsger': [url, token, signingToken],
      'school/cs3/projects/lab-1-barbara': [url, token, signingToken],
      'school/cs3/content-cs3': [url, token, signingToken],
    });
    expect(result).toEqual({
      classrooms: 1,
      projects: 3,
      created: 0,
      updated: 3,
      failed: 0,
      skipped: 0,
    });
    // The signing token is stored encrypted.
    expect(instances[SCHOOL_INSTANCE].webhook_signing_token).not.toContain(signingToken);
  });

  it('gives each school Gitlab its own receiver, token and signing token', async () => {
    mocks.classroomFindMany.mockResolvedValue([
      ON_SCHOOL,
      classroom('cs8', OTHER_SCHOOL_INSTANCE, ['lab-1-d'], null),
    ]);

    await nightly();

    const school = receiver(SCHOOL_INSTANCE);
    const other = receiver(OTHER_SCHOOL_INSTANCE);
    expect(other.url).not.toBe(school.url);
    expect(other.signingToken).not.toBe(school.signingToken);
    expect(hooks()['school/cs8/projects/lab-1-d']).toEqual([
      other.url,
      webhookSecret(OTHER_SCHOOL_INSTANCE),
      other.signingToken,
    ]);
    expect(hooks()['school/cs3/projects/lab-1-edsger'][0]).toBe(school.url);
  });

  it('keeps a school Gitlab’s receiver from one run to the next', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL]);

    await nightly();
    const first = receiver(SCHOOL_INSTANCE);
    await one('id-cs3');

    expect(receiver(SCHOOL_INSTANCE)).toEqual(first);
    for (const [, , url, , signingToken] of mocks.ensureProjectPushHook.mock.calls) {
      expect([url, signingToken]).toEqual([first.url, first.signingToken]);
    }
  });

  it('skips a school Gitlab’s classroom when WEBAPP_URL is unset: counted, and no hook touched', async () => {
    delete process.env.WEBAPP_URL;

    const result = await nightly();

    expect(Object.keys(hooks()).some(path => path.startsWith('school/cs3/'))).toBe(false);
    // Its two student projects and its content project.
    expect(result).toEqual({
      classrooms: 3,
      projects: 5,
      created: 0,
      updated: 5,
      failed: 0,
      skipped: 3,
    });
    expect(mocks.warn).toHaveBeenCalledWith(expect.any(String), { classroom: 'cs3' });
    // No receiver is made for an address that cannot be built.
    expect(instances[SCHOOL_INSTANCE].webhook_id).toBeNull();
  });

  it('does not even build a provider for a skipped classroom', async () => {
    delete process.env.WEBAPP_URL;
    mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL]);

    const result = await one('id-cs3');

    expect(mocks.getGitProvider).not.toHaveBeenCalled();
    expect(mocks.ensureProjectPushHook).not.toHaveBeenCalled();
    expect(result).toMatchObject({ classrooms: 1, projects: 0, skipped: 3, failed: 0 });
  });

  it('counts only the projects there are: no content project, no extra skip', async () => {
    delete process.env.WEBAPP_URL;
    mocks.classroomFindMany.mockResolvedValue([
      classroom('cs4', SCHOOL_INSTANCE, ['lab-1-a'], null),
    ]);

    await expect(nightly()).resolves.toMatchObject({ skipped: 1, projects: 0 });
  });

  it('skips a classroom whose instance row is gone', async () => {
    mocks.classroomFindMany.mockResolvedValue([classroom('cs5', 'inst-gone', ['lab-1-a'])]);

    await expect(nightly()).resolves.toMatchObject({ skipped: 2, projects: 0, failed: 0 });
    expect(mocks.ensureProjectPushHook).not.toHaveBeenCalled();
  });

  it('skips the gitlab.classmoji.io classroom when ITS URL is unset, and still repairs the others', async () => {
    delete process.env.GITLAB_CLASSMOJI_WEBHOOK_URL;

    const result = await nightly();

    expect(Object.keys(hooks()).sort()).toEqual([
      'school/cs1/content-cs1',
      'school/cs1/projects/lab-1-ada',
      'school/cs1/projects/lab-1-grace',
      'school/cs3/content-cs3',
      'school/cs3/projects/lab-1-barbara',
      'school/cs3/projects/lab-1-edsger',
    ]);
    // cs2 (1 + content): never the default URL, and never the web app, for it.
    expect(result).toMatchObject({ projects: 6, skipped: 2 });
    expect(instances[CLASSMOJI_INSTANCE].webhook_id).toBeNull();
  });

  it('skips the default classroom when GITLAB_WEBHOOK_URL is unset, and still repairs the others', async () => {
    delete process.env.GITLAB_WEBHOOK_URL;

    const result = await nightly();

    expect(Object.keys(hooks()).sort()).toEqual([
      'school/cs2/content-cs2',
      'school/cs2/projects/lab-1-alan',
      'school/cs3/content-cs3',
      'school/cs3/projects/lab-1-barbara',
      'school/cs3/projects/lab-1-edsger',
    ]);
    expect(result).toMatchObject({ projects: 5, skipped: 3 });
  });

  it('looks each Gitlab up once, however many classrooms are on it', async () => {
    mocks.classroomFindMany.mockResolvedValue([
      ON_CLASSMOJI,
      classroom('cs6', CLASSMOJI_INSTANCE, ['lab-1-b']),
      ON_SCHOOL,
      classroom('cs7', SCHOOL_INSTANCE, ['lab-1-c']),
    ]);

    await nightly();

    const lookups = (id: string) =>
      mocks.instanceFindUnique.mock.calls.filter(([args]) => args.where.id === id).length;
    const twoClassroomsEach = [lookups(CLASSMOJI_INSTANCE), lookups(SCHOOL_INSTANCE)];
    // Its host, once.
    expect(twoClassroomsEach[0]).toBe(1);
    // A receiver is made once, and asked whether it signs once.
    expect(
      mocks.instanceUpdateMany.mock.calls.filter(([args]) => 'webhook_id' in args.data)
    ).toHaveLength(1);
    expect(mocks.signsWebhooks).toHaveBeenCalledTimes(1);

    // No more lookups than for one classroom on each (the school's receiver now exists).
    mocks.instanceFindUnique.mockClear();
    mocks.classroomFindMany.mockResolvedValue([ON_CLASSMOJI, ON_SCHOOL]);
    instances[SCHOOL_INSTANCE].webhook_id = null;
    instances[SCHOOL_INSTANCE].webhook_signing_token = null;
    await nightly();
    expect([lookups(CLASSMOJI_INSTANCE), lookups(SCHOOL_INSTANCE)]).toEqual(twoClassroomsEach);
  });
});

describe('turning signatures on for a school Gitlab', () => {
  const required = (instanceId: string) => instances[instanceId].webhook_signatures_required_at;

  it('requires signatures after a full run on a Gitlab that signs, with every hook written', async () => {
    const result = await nightly();

    expect(result).toMatchObject({ failed: 0, skipped: 0 });
    expect(required(SCHOOL_INSTANCE)).toBeInstanceOf(Date);
    // Every one of its hooks got the signing token first.
    const { signingToken } = receiver(SCHOOL_INSTANCE);
    const schoolHooks = Object.entries(hooks()).filter(([path]) => path.startsWith('school/cs3/'));
    expect(schoolHooks).toHaveLength(3);
    for (const [, [, , sent]] of schoolHooks) expect(sent).toBe(signingToken);
  });

  it('asks, for that Gitlab only, whether a classroom without a class subgroup exists', async () => {
    await nightly();

    expect(mocks.classroomCount).toHaveBeenCalledExactlyOnceWith({
      where: {
        git_namespace: null,
        git_organization: { provider: 'GITLAB', gitlab_instance_id: SCHOOL_INSTANCE },
      },
    });
  });

  it.each([[1], [3]])(
    'does not require them while %i classroom(s) without a class subgroup exist on that Gitlab',
    async count => {
      // Not walked by the repair, so its hooks may never have got the signing token.
      unwalked[SCHOOL_INSTANCE] = count;

      const result = await nightly();

      expect(result).toMatchObject({ failed: 0, skipped: 0 });
      expect(required(SCHOOL_INSTANCE)).toBeNull();
      expect(mocks.instanceUpdateMany.mock.calls.flat()).not.toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({ webhook_signatures_required_at: expect.anything() }),
        })
      );
      // The hooks it did walk still got the signing token.
      expect(hooks()['school/cs3/content-cs3'][2]).toBe(receiver(SCHOOL_INSTANCE).signingToken);
    }
  );

  it('requires them on the next full run once no such classroom is left', async () => {
    unwalked[SCHOOL_INSTANCE] = 1;
    await nightly();
    expect(required(SCHOOL_INSTANCE)).toBeNull();

    unwalked[SCHOOL_INSTANCE] = 0;
    await nightly();

    expect(required(SCHOOL_INSTANCE)).toBeInstanceOf(Date);
  });

  it('a classroom without a class subgroup on one Gitlab does not hold back another', async () => {
    mocks.classroomFindMany.mockResolvedValue([
      ON_SCHOOL,
      classroom('cs8', OTHER_SCHOOL_INSTANCE, ['lab-1-d'], null),
    ]);
    unwalked[OTHER_SCHOOL_INSTANCE] = 1;

    await nightly();

    expect(required(SCHOOL_INSTANCE)).toBeInstanceOf(Date);
    expect(required(OTHER_SCHOOL_INSTANCE)).toBeNull();
  });

  it('does not count for a Gitlab that does not sign, had a failure, or on a one-classroom run', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL]);
    mocks.signsWebhooks.mockResolvedValue(false);
    await nightly();
    mocks.signsWebhooks.mockResolvedValue(true);
    mocks.ensureProjectPushHook.mockRejectedValueOnce(new Error('403'));
    await expect(nightly()).resolves.toMatchObject({ failed: 1 });
    await one('id-cs3');

    expect(mocks.classroomCount).not.toHaveBeenCalled();
    expect(required(SCHOOL_INSTANCE)).toBeNull();
  });

  it('never requires them for the default Gitlab or gitlab.classmoji.io, and does not ask whether they sign', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_DEFAULT, ON_CLASSMOJI]);

    await nightly();

    expect(mocks.signsWebhooks).not.toHaveBeenCalled();
    expect(mocks.classroomCount).not.toHaveBeenCalled();
    expect(mocks.instanceUpdateMany).not.toHaveBeenCalled();
    expect(required(CLASSMOJI_INSTANCE)).toBeNull();
  });

  it('does not require them after a run for one classroom, however clean', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL]);

    const result = await one('id-cs3');

    expect(result).toMatchObject({ projects: 3, updated: 3, failed: 0 });
    // The hooks did get the signing token; other classrooms’ hooks may not have it.
    expect(hooks()['school/cs3/content-cs3'][2]).toBe(receiver(SCHOOL_INSTANCE).signingToken);
    expect(required(SCHOOL_INSTANCE)).toBeNull();
  });

  it('does not require them on a Gitlab that does not sign (older than 19.1)', async () => {
    mocks.signsWebhooks.mockResolvedValue(false);

    await nightly();

    expect(required(SCHOOL_INSTANCE)).toBeNull();
    // It still gets the signing token on every hook: an upgrade starts signing.
    expect(hooks()['school/cs3/content-cs3'][2]).toBe(receiver(SCHOOL_INSTANCE).signingToken);
  });

  it.each([
    ['first', 0],
    ['last', 2],
  ])('does not require them when its %s hook could not be written', async (_label, failing) => {
    mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL]);
    for (let i = 0; i < 3; i++) {
      if (i === failing) mocks.ensureProjectPushHook.mockRejectedValueOnce(new Error('403'));
      else mocks.ensureProjectPushHook.mockResolvedValueOnce('updated');
    }

    const result = await nightly();

    expect(result).toMatchObject({ failed: 1, updated: 2 });
    expect(required(SCHOOL_INSTANCE)).toBeNull();
  });

  it('does not require them when one classroom of that Gitlab has no usable connection, whichever comes first', async () => {
    const broken = classroom('cs9', SCHOOL_INSTANCE, ['lab-1-e']);
    const failFor = (slug: string) => (org: unknown) => {
      if ((org as { broken?: string }).broken === slug) throw new Error('no connection');
      return {
        ensureProjectPushHook: (...a: unknown[]) => mocks.ensureProjectPushHook(...a),
        signsWebhooks: (...a: unknown[]) => mocks.signsWebhooks(...a),
      };
    };
    const brokenOrg = { ...broken.git_organization, broken: 'cs9' };
    mocks.getGitProvider.mockImplementation(failFor('cs9'));

    for (const order of [
      [{ ...broken, git_organization: brokenOrg }, ON_SCHOOL],
      [ON_SCHOOL, { ...broken, git_organization: brokenOrg }],
    ]) {
      mocks.classroomFindMany.mockResolvedValue(order);
      const result = await nightly();
      expect(result).toMatchObject({ failed: 1, updated: 3 });
      expect(required(SCHOOL_INSTANCE)).toBeNull();
    }
  });

  it('a failure on one Gitlab does not keep another from requiring signatures', async () => {
    mocks.classroomFindMany.mockResolvedValue([
      ON_DEFAULT,
      ON_SCHOOL,
      classroom('cs8', OTHER_SCHOOL_INSTANCE, ['lab-1-d'], null),
    ]);
    mocks.ensureProjectPushHook.mockImplementation(async (group: string) => {
      if (group.startsWith('school/cs1') || group.startsWith('school/cs8')) throw new Error('403');
      return 'updated';
    });

    await nightly();

    expect(required(SCHOOL_INSTANCE)).toBeInstanceOf(Date);
    expect(required(OTHER_SCHOOL_INSTANCE)).toBeNull();
  });

  it('asks each Gitlab itself whether it signs', async () => {
    const providers = new Map<string, { signs: boolean }>([
      [SCHOOL_INSTANCE, { signs: false }],
      [OTHER_SCHOOL_INSTANCE, { signs: true }],
    ]);
    mocks.getGitProvider.mockImplementation((org: { gitlab_instance_id: string }) => ({
      ensureProjectPushHook: (...a: unknown[]) => mocks.ensureProjectPushHook(...a),
      signsWebhooks: async () => providers.get(org.gitlab_instance_id)?.signs ?? false,
    }));
    mocks.classroomFindMany.mockResolvedValue([
      ON_SCHOOL,
      classroom('cs8', OTHER_SCHOOL_INSTANCE, ['lab-1-d'], null),
    ]);

    await nightly();

    expect(required(SCHOOL_INSTANCE)).toBeNull();
    expect(required(OTHER_SCHOOL_INSTANCE)).toBeInstanceOf(Date);
  });

  it('does not require them of a Gitlab no signed delivery has come from, until one has', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL]);
    instances[SCHOOL_INSTANCE].webhook_signed_delivery_at = null;

    // Its version says it signs, and every hook was written.
    await expect(nightly()).resolves.toMatchObject({ failed: 0, updated: 3 });
    expect(mocks.signsWebhooks).toHaveBeenCalled();
    expect(required(SCHOOL_INSTANCE)).toBeNull();

    instances[SCHOOL_INSTANCE].webhook_signed_delivery_at = new Date('2026-12-01T00:00:00.000Z');
    await nightly();
    expect(required(SCHOOL_INSTANCE)).toBeInstanceOf(Date);
  });

  it('asks whether a Gitlab signs once, of the first classroom whose connection works', async () => {
    const broken = classroom('cs9', SCHOOL_INSTANCE, ['lab-1-e']);
    const brokenOrg = { ...broken.git_organization, broken: true };
    const second = classroom('cs10', SCHOOL_INSTANCE, ['lab-1-f']);
    mocks.getGitProvider.mockImplementation((org: { broken?: boolean }) => {
      if (org.broken) throw new Error('no connection');
      return {
        ensureProjectPushHook: (...a: unknown[]) => mocks.ensureProjectPushHook(...a),
        signsWebhooks: (...a: unknown[]) => mocks.signsWebhooks(...a),
      };
    });

    // The classroom with no connection comes first: the next one is still asked.
    mocks.classroomFindMany.mockResolvedValue([
      { ...broken, git_organization: brokenOrg },
      ON_SCHOOL,
      second,
    ]);
    await nightly();
    expect(mocks.signsWebhooks).toHaveBeenCalledTimes(1);
    // Still not required: one of its classrooms was not repaired.
    expect(required(SCHOOL_INSTANCE)).toBeNull();

    // And once per Gitlab when every connection works, not once per classroom.
    mocks.signsWebhooks.mockClear();
    mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL, second]);
    await nightly();
    expect(mocks.signsWebhooks).toHaveBeenCalledTimes(1);
    expect(required(SCHOOL_INSTANCE)).toBeInstanceOf(Date);
  });

  it('does not require them when a hook could not be written because its project was not found (404)', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL]);
    mocks.ensureProjectPushHook
      .mockResolvedValueOnce('updated')
      .mockRejectedValueOnce(Object.assign(new Error('404 Project Not Found'), { status: 404 }))
      .mockResolvedValueOnce('updated');

    const result = await nightly();

    // Counted and logged as a failure, and one like any other: a 404 does not
    // say the project has no hook left to refuse.
    expect(result).toMatchObject({ failed: 1, updated: 2 });
    expect(mocks.warn).toHaveBeenCalledWith(
      'Could not repair the Gitlab webhook',
      expect.objectContaining({ error: '404 Project Not Found' })
    );
    expect(required(SCHOOL_INSTANCE)).toBeNull();

    // The next full run, with every hook written, requires them.
    mocks.ensureProjectPushHook.mockReset().mockResolvedValue('updated');
    await nightly();
    expect(required(SCHOOL_INSTANCE)).toBeInstanceOf(Date);
  });

  it.each([[401], [403], [404], [500], [undefined]])(
    'does not require them when a hook could not be written with status %s',
    async status => {
      mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL]);
      mocks.ensureProjectPushHook.mockRejectedValueOnce(
        Object.assign(new Error('refused'), { status })
      );

      await expect(nightly()).resolves.toMatchObject({ failed: 1, updated: 2 });
      expect(required(SCHOOL_INSTANCE)).toBeNull();
    }
  );

  it('keeps the first date on a Gitlab whose signatures are already required', async () => {
    const since = new Date('2026-11-01T00:00:00.000Z');
    instances[SCHOOL_INSTANCE].webhook_signatures_required_at = since;

    await nightly();

    expect(required(SCHOOL_INSTANCE)).toBe(since);
  });

  it('never turns them off again: a later run with a failure leaves them required', async () => {
    await nightly();
    const since = required(SCHOOL_INSTANCE);
    expect(since).toBeInstanceOf(Date);

    mocks.ensureProjectPushHook.mockRejectedValue(new Error('403'));
    mocks.signsWebhooks.mockResolvedValue(false);
    await nightly();

    expect(required(SCHOOL_INSTANCE)).toBe(since);
  });
});

describe('the rest of the repair', () => {
  it('does nothing without GITLAB_WEBHOOK_SECRET', async () => {
    delete process.env.GITLAB_WEBHOOK_SECRET;

    await expect(nightly()).resolves.toEqual({
      classrooms: 0,
      projects: 0,
      created: 0,
      updated: 0,
      failed: 0,
      skipped: 0,
    });
    expect(mocks.classroomFindMany).not.toHaveBeenCalled();
  });

  it('counts created, updated and failed hooks, and carries on after a failure', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_DEFAULT]);
    mocks.ensureProjectPushHook
      .mockResolvedValueOnce('created')
      .mockRejectedValueOnce(new Error('403'))
      .mockResolvedValueOnce('updated');

    await expect(nightly()).resolves.toEqual({
      classrooms: 1,
      projects: 3,
      created: 1,
      updated: 1,
      failed: 1,
      skipped: 0,
    });
  });

  it('counts a classroom with no usable Gitlab connection as failed, not skipped', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_DEFAULT]);
    mocks.getGitProvider.mockImplementation(() => {
      throw new Error('no connection');
    });

    await expect(nightly()).resolves.toMatchObject({ failed: 2, skipped: 0, projects: 0 });
  });

  it('the on-demand run reads only the classroom it was asked for', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_CLASSMOJI]);

    await one('id-cs2');

    const { where } = mocks.classroomFindMany.mock.calls[0][0];
    expect(JSON.stringify(where)).toContain('id-cs2');
    expect(hooks()['school/cs2/projects/lab-1-alan']).toEqual([
      CLASSMOJI_URL,
      webhookSecret(CLASSMOJI_INSTANCE),
      null,
    ]);
  });
});
