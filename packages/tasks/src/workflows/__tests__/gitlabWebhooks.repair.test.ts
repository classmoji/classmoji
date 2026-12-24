/**
 * The webhook repair points each Gitlab classroom's projects at the hosted
 * webhook endpoint of ITS OWN Gitlab, with that Gitlab's own token.
 *
 * An endpoint checks one secret and accepts only its own Gitlab's projects,
 * so a hook registered with another Gitlab's URL or token would deliver
 * events that are refused or ignored. A classroom on a Gitlab with no
 * endpoint is left alone (its pushes are polled).
 *
 * `gitlabInstance.webhookUrl` and `webhookSecret` run for real, over a faked
 * `gitlab_instances` table.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  classroomFindMany: vi.fn(),
  instanceFindUnique: vi.fn(),
  ensureProjectPushHook: vi.fn(),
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
    classroom: { findMany: (...a: unknown[]) => mocks.classroomFindMany(...a) },
    gitLabInstance: { findUnique: (...a: unknown[]) => mocks.instanceFindUnique(...a) },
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
const { webhookSecret } =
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
const CLASSMOJI_INSTANCE = 'inst-classmoji';
const SCHOOL_INSTANCE = 'inst-school';
const HOSTS: Record<string, string> = {
  [CLASSMOJI_INSTANCE]: 'https://gitlab.classmoji.io',
  [SCHOOL_INSTANCE]: 'https://gitlab.school.edu',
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

/** Every `ensureProjectPushHook` call as `group/project → [url, token]`. */
const hooks = () =>
  Object.fromEntries(
    mocks.ensureProjectPushHook.mock.calls.map(([group, project, url, token]) => [
      `${group}/${project}`,
      [url, token],
    ])
  );

const ENV_KEYS = [
  'GITLAB_URL',
  'GITLAB_ISSUER',
  'GITLAB_WEBHOOK_URL',
  'GITLAB_CLASSMOJI_WEBHOOK_URL',
  'GITLAB_WEBHOOK_SECRET',
] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.GITLAB_WEBHOOK_URL = DEFAULT_URL;
  process.env.GITLAB_CLASSMOJI_WEBHOOK_URL = CLASSMOJI_URL;
  process.env.GITLAB_WEBHOOK_SECRET = 'root-secret';
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.classroomFindMany.mockResolvedValue([ON_DEFAULT, ON_CLASSMOJI, ON_SCHOOL]);
  mocks.instanceFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    HOSTS[where.id] ? { id: where.id, host: HOSTS[where.id] } : null
  );
  mocks.ensureProjectPushHook.mockResolvedValue('updated');
  mocks.getGitProvider.mockReturnValue({
    ensureProjectPushHook: (...a: unknown[]) => mocks.ensureProjectPushHook(...a),
  });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('each classroom is repaired against its own Gitlab’s endpoint', () => {
  it('gives the default and the gitlab.classmoji.io classrooms each their own URL and token', async () => {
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
      'school/cs1/projects/lab-1-ada': [DEFAULT_URL, defaultToken],
      'school/cs1/projects/lab-1-grace': [DEFAULT_URL, defaultToken],
      'school/cs1/content-cs1': [DEFAULT_URL, defaultToken],
      'school/cs2/projects/lab-1-alan': [CLASSMOJI_URL, classmojiToken],
      'school/cs2/content-cs2': [CLASSMOJI_URL, classmojiToken],
    });
  });

  it('skips a classroom on a Gitlab with no endpoint: counted, and no hook touched', async () => {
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
  });

  it('does not even build a provider for a skipped classroom', async () => {
    mocks.classroomFindMany.mockResolvedValue([ON_SCHOOL]);

    const result = await one('id-cs3');

    expect(mocks.getGitProvider).not.toHaveBeenCalled();
    expect(mocks.ensureProjectPushHook).not.toHaveBeenCalled();
    expect(result).toMatchObject({ classrooms: 1, projects: 0, skipped: 3, failed: 0 });
  });

  it('counts only the projects there are: no content project, no extra skip', async () => {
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

  it('skips the gitlab.classmoji.io classroom when ITS URL is unset, and still repairs the default one', async () => {
    delete process.env.GITLAB_CLASSMOJI_WEBHOOK_URL;

    const result = await nightly();

    expect(Object.keys(hooks()).sort()).toEqual([
      'school/cs1/content-cs1',
      'school/cs1/projects/lab-1-ada',
      'school/cs1/projects/lab-1-grace',
    ]);
    // cs2 (1 + content) and cs3 (2 + content): never the default URL for them.
    expect(result).toMatchObject({ projects: 3, skipped: 5 });
  });

  it('skips the default classroom when GITLAB_WEBHOOK_URL is unset, and still repairs gitlab.classmoji.io', async () => {
    delete process.env.GITLAB_WEBHOOK_URL;

    const result = await nightly();

    expect(Object.keys(hooks()).sort()).toEqual([
      'school/cs2/content-cs2',
      'school/cs2/projects/lab-1-alan',
    ]);
    expect(result).toMatchObject({ projects: 2, skipped: 6 });
  });

  it('looks each Gitlab up once, however many classrooms are on it', async () => {
    mocks.classroomFindMany.mockResolvedValue([
      ON_CLASSMOJI,
      classroom('cs6', CLASSMOJI_INSTANCE, ['lab-1-b']),
      ON_SCHOOL,
      classroom('cs7', SCHOOL_INSTANCE, ['lab-1-c']),
    ]);

    await nightly();

    const ids = mocks.instanceFindUnique.mock.calls.map(([args]) => args.where.id).sort();
    expect(ids).toEqual([CLASSMOJI_INSTANCE, SCHOOL_INSTANCE]);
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
    ]);
  });
});
