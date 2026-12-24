import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const findUniqueMock = vi.fn();
const classroomFindManyMock = vi.fn();
const getClassmojiHookStatus = vi.fn();
vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitLabInstance: { findUnique: (...a: unknown[]) => findUniqueMock(...a) },
    classroom: { findMany: (...a: unknown[]) => classroomFindManyMock(...a) },
  }),
}));
// checkHealth loads the provider lazily; only its hook status is read here.
vi.mock('../../git/index.ts', () => ({
  getGitProvider: () => ({
    getClassmojiHookStatus: (...a: unknown[]) => getClassmojiHookStatus(...a),
  }),
}));

const svc = await import('../gitlabInstance.service.ts');

const ENV_KEYS = [
  'GITLAB_URL',
  'GITLAB_ISSUER',
  'GITLAB_CLIENT_ID',
  'GITLAB_CLIENT_SECRET',
  'GITLAB_WEBHOOK_URL',
  'GITLAB_CLASSMOJI_WEBHOOK_URL',
  'GITLAB_WEBHOOK_SECRET',
] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  findUniqueMock.mockReset();
  classroomFindManyMock.mockReset().mockResolvedValue([]);
  getClassmojiHookStatus.mockReset().mockResolvedValue('ok');
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('client secret encryption', () => {
  it('round-trips and never stores the plain secret', () => {
    const stored = svc.encryptSecret('gloas-secret');
    expect(stored).not.toContain('gloas-secret');
    expect(svc.decryptSecret(stored)).toBe('gloas-secret');
  });

  it('refuses a tampered value', () => {
    const stored = svc.encryptSecret('gloas-secret');
    const parts = stored.split('.');
    parts[3] = Buffer.from('other').toString('base64url');
    expect(() => svc.decryptSecret(parts.join('.'))).toThrow();
  });
});

describe('oauthClient', () => {
  it('uses env for the default instance', async () => {
    process.env.GITLAB_CLIENT_ID = 'cid';
    process.env.GITLAB_CLIENT_SECRET = 'cs';
    await expect(svc.oauthClient(null)).resolves.toEqual({
      instanceId: null,
      host: 'https://gitlab.com',
      clientId: 'cid',
      clientSecret: 'cs',
    });
  });

  it('uses the row (decrypted) for a self-managed instance', async () => {
    findUniqueMock.mockResolvedValueOnce({
      id: 'i1',
      host: 'https://gitlab.school.edu',
      client_id: 'school-cid',
      client_secret: svc.encryptSecret('school-cs'),
      disabled_at: null,
      approved_at: new Date('2026-01-01'),
    });
    await expect(svc.oauthClient('i1')).resolves.toEqual({
      instanceId: 'i1',
      host: 'https://gitlab.school.edu',
      clientId: 'school-cid',
      clientSecret: 'school-cs',
    });
  });

  it('refuses a disabled instance unless a refresh asks', async () => {
    const row = {
      id: 'i1',
      host: 'https://gitlab.school.edu',
      client_id: 'c',
      client_secret: svc.encryptSecret('s'),
      disabled_at: new Date(),
      approved_at: new Date('2026-01-01'),
    };
    findUniqueMock.mockResolvedValue(row);
    await expect(svc.oauthClient('i1')).rejects.toMatchObject({ code: 'disabled' });
    await expect(svc.oauthClient('i1', { allowDisabled: true })).resolves.toMatchObject({
      instanceId: 'i1',
    });
  });

  it('refuses a pending instance, even for a refresh', async () => {
    findUniqueMock.mockResolvedValue({
      id: 'i1',
      host: 'https://gitlab.school.edu',
      client_id: 'c',
      client_secret: svc.encryptSecret('s'),
      disabled_at: null,
      approved_at: null,
    });
    await expect(svc.oauthClient('i1')).rejects.toMatchObject({ code: 'pending' });
    await expect(svc.oauthClient('i1', { allowDisabled: true })).rejects.toMatchObject({
      code: 'pending',
    });
  });

  it('reports an unconfigured default instance', async () => {
    await expect(svc.oauthClient(null)).rejects.toMatchObject({ code: 'not_configured' });
  });
});

const DEFAULT_URL = 'https://hooks.trigger.example/webhooks/gitlab';
const CLASSMOJI_URL = 'https://hooks.trigger.example/webhooks/gitlab-classmoji';
const CLASSMOJI_INSTANCE = 'inst-classmoji';
const SCHOOL_INSTANCE = 'inst-school';

/** The `gitlab_instances` rows the mocked table holds, by id. */
const instanceRows = (rows: Record<string, string>) => {
  findUniqueMock.mockImplementation(async ({ where }: { where: { id?: string } }) =>
    where.id && rows[where.id] ? { id: where.id, host: rows[where.id] } : null
  );
};
const TWO_INSTANCES = {
  [CLASSMOJI_INSTANCE]: 'https://gitlab.classmoji.io',
  [SCHOOL_INSTANCE]: 'https://gitlab.school.edu',
};

describe('webhookUrl', () => {
  beforeEach(() => {
    process.env.GITLAB_WEBHOOK_URL = `${DEFAULT_URL}//`;
    process.env.GITLAB_CLASSMOJI_WEBHOOK_URL = `${CLASSMOJI_URL}/`;
    instanceRows(TWO_INSTANCES);
  });

  it('is GITLAB_WEBHOOK_URL for the default instance, without trailing slashes', async () => {
    await expect(svc.webhookUrl(null)).resolves.toBe(DEFAULT_URL);
    await expect(svc.webhookUrl(undefined)).resolves.toBe(DEFAULT_URL);
    await expect(svc.webhookUrl('')).resolves.toBe(DEFAULT_URL);
    // The default instance is env-configured: no row is read for it.
    expect(findUniqueMock).not.toHaveBeenCalled();
  });

  it('is GITLAB_CLASSMOJI_WEBHOOK_URL for the instance whose host is gitlab.classmoji.io', async () => {
    await expect(svc.webhookUrl(CLASSMOJI_INSTANCE)).resolves.toBe(CLASSMOJI_URL);
    expect(findUniqueMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: CLASSMOJI_INSTANCE } })
    );
  });

  it('is null for any other instance: it has no endpoint, even with both URLs set', async () => {
    await expect(svc.webhookUrl(SCHOOL_INSTANCE)).resolves.toBeNull();
  });

  it.each([
    ['a subdomain of it', 'https://evil.gitlab.classmoji.io'],
    ['a host that only starts with it', 'https://gitlab.classmoji.io.evil.example'],
    ['it on another port', 'https://gitlab.classmoji.io:8443'],
    ['gitlab.com registered as an instance', 'https://gitlab.com'],
  ])('is null for an instance whose host is %s', async (_label, host) => {
    instanceRows({ other: host });
    await expect(svc.webhookUrl('other')).resolves.toBeNull();
  });

  it('matches the stored host however it was written', async () => {
    instanceRows({ [CLASSMOJI_INSTANCE]: 'https://GitLab.Classmoji.io/' });
    await expect(svc.webhookUrl(CLASSMOJI_INSTANCE)).resolves.toBe(CLASSMOJI_URL);
  });

  it('is null, not a throw, for an instance that no longer exists', async () => {
    await expect(svc.webhookUrl('gone')).resolves.toBeNull();
  });

  it('is null for each instance whose own URL is not configured, never the other one', async () => {
    delete process.env.GITLAB_CLASSMOJI_WEBHOOK_URL;
    await expect(svc.webhookUrl(CLASSMOJI_INSTANCE)).resolves.toBeNull();
    await expect(svc.webhookUrl(null)).resolves.toBe(DEFAULT_URL);

    process.env.GITLAB_CLASSMOJI_WEBHOOK_URL = CLASSMOJI_URL;
    delete process.env.GITLAB_WEBHOOK_URL;
    await expect(svc.webhookUrl(null)).resolves.toBeNull();
    await expect(svc.webhookUrl(CLASSMOJI_INSTANCE)).resolves.toBe(CLASSMOJI_URL);

    process.env.GITLAB_WEBHOOK_URL = '';
    await expect(svc.webhookUrl(null)).resolves.toBeNull();
  });

  it('where the default Gitlab is itself gitlab.classmoji.io, only the default endpoint is used', async () => {
    process.env.GITLAB_URL = 'https://gitlab.classmoji.io';

    await expect(svc.webhookUrl(null)).resolves.toBe(DEFAULT_URL);
    // A leftover instance row for the same host gets no second endpoint.
    await expect(svc.webhookUrl(CLASSMOJI_INSTANCE)).resolves.toBeNull();
    await expect(svc.webhookUrl(SCHOOL_INSTANCE)).resolves.toBeNull();
  });
});

describe('webhookEndpointHost', () => {
  it('names the endpoints the tasks declare', () => {
    expect(svc.GITLAB_WEBHOOK_ENDPOINT).toBe('gitlab');
    expect(svc.GITLAB_CLASSMOJI_WEBHOOK_ENDPOINT).toBe('gitlab-classmoji');
    expect(svc.CLASSMOJI_GITLAB_HOST).toBe('https://gitlab.classmoji.io');
    // Already in the form hosts are compared in.
    expect(svc.normalizeHost(svc.CLASSMOJI_GITLAB_HOST)).toBe(svc.CLASSMOJI_GITLAB_HOST);
  });

  it('is the default host for `gitlab`, following GITLAB_URL', () => {
    expect(svc.webhookEndpointHost('gitlab')).toBe('https://gitlab.com');
    process.env.GITLAB_URL = 'https://git.school.example/';
    expect(svc.webhookEndpointHost('gitlab')).toBe('https://git.school.example');
  });

  it('is gitlab.classmoji.io for `gitlab-classmoji`, whatever the default host', () => {
    expect(svc.webhookEndpointHost('gitlab-classmoji')).toBe('https://gitlab.classmoji.io');
    process.env.GITLAB_URL = 'https://git.school.example';
    expect(svc.webhookEndpointHost('gitlab-classmoji')).toBe('https://gitlab.classmoji.io');
  });

  it('gives `gitlab-classmoji` no host when the default Gitlab is itself gitlab.classmoji.io', () => {
    process.env.GITLAB_URL = 'https://gitlab.classmoji.io/';
    expect(svc.webhookEndpointHost('gitlab-classmoji')).toBeNull();
    expect(svc.webhookEndpointHost('gitlab')).toBe('https://gitlab.classmoji.io');

    delete process.env.GITLAB_URL;
    process.env.GITLAB_ISSUER = 'https://GITLAB.classmoji.io';
    expect(svc.webhookEndpointHost('gitlab-classmoji')).toBeNull();
  });

  it.each([
    ['github'],
    ['stripe'],
    ['autograde'],
    ['gitlab-school'],
    ['Gitlab'],
    ['gitlab '],
    [''],
    [null],
    [undefined],
  ])('is null for %j: not a Gitlab endpoint', endpointId => {
    expect(svc.webhookEndpointHost(endpointId)).toBeNull();
  });

  it('every instance with a webhook URL has exactly the endpoint that accepts its host', async () => {
    process.env.GITLAB_WEBHOOK_URL = DEFAULT_URL;
    process.env.GITLAB_CLASSMOJI_WEBHOOK_URL = CLASSMOJI_URL;
    instanceRows(TWO_INSTANCES);

    // What registers hooks (webhookUrl) and what accepts their events
    // (webhookEndpointHost) must agree, or hooks deliver to an endpoint that
    // ignores them.
    expect(svc.webhookEndpointHost('gitlab')).toBe(await svc.hostFor(null));
    await expect(svc.webhookUrl(null)).resolves.toBe(DEFAULT_URL);
    expect(svc.webhookEndpointHost('gitlab-classmoji')).toBe(await svc.hostFor(CLASSMOJI_INSTANCE));
    await expect(svc.webhookUrl(CLASSMOJI_INSTANCE)).resolves.toBe(CLASSMOJI_URL);
    for (const endpoint of ['gitlab', 'gitlab-classmoji']) {
      expect(svc.webhookEndpointHost(endpoint)).not.toBe(await svc.hostFor(SCHOOL_INSTANCE));
    }
  });
});

describe('checkHealth', () => {
  const openid = (host: string) =>
    Response.json({
      authorization_endpoint: `${host}/oauth/authorize`,
      token_endpoint: `${host}/oauth/token`,
    });

  beforeEach(() => {
    process.env.GITLAB_WEBHOOK_URL = DEFAULT_URL;
    process.env.GITLAB_CLASSMOJI_WEBHOOK_URL = CLASSMOJI_URL;
    instanceRows(TWO_INSTANCES);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => openid(new URL(String(input)).origin))
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports a Gitlab with no webhook endpoint as reachable, with no error and no hooks checked', async () => {
    classroomFindManyMock.mockResolvedValue([
      {
        git_namespace: 'school/cs1',
        git_organization: { provider: 'GITLAB', gitlab_instance_id: SCHOOL_INSTANCE },
        git_repos: [{ name: 'lab-1-ada' }],
      },
    ]);

    await expect(svc.checkHealth(SCHOOL_INSTANCE)).resolves.toEqual({
      reachable: true,
      error: null,
      projectsChecked: 0,
      missingHooks: 0,
      failingHooks: 0,
      examples: [],
    });
    // Its pushes are polled: no project is asked about a hook it never had.
    expect(classroomFindManyMock).not.toHaveBeenCalled();
    expect(getClassmojiHookStatus).not.toHaveBeenCalled();
  });

  it('still reports no error for a Gitlab with no endpoint when no webhook URL is set at all', async () => {
    delete process.env.GITLAB_WEBHOOK_URL;
    delete process.env.GITLAB_CLASSMOJI_WEBHOOK_URL;

    await expect(svc.checkHealth(SCHOOL_INSTANCE)).resolves.toEqual({
      reachable: true,
      error: null,
      projectsChecked: 0,
      missingHooks: 0,
      failingHooks: 0,
      examples: [],
    });
    expect(classroomFindManyMock).not.toHaveBeenCalled();
    expect(getClassmojiHookStatus).not.toHaveBeenCalled();
  });

  it.each([
    ['unset', undefined, 'https://gitlab.classmoji.io'],
    ['empty', '', 'https://gitlab.classmoji.io'],
    ['unset, its host stored in another spelling', undefined, 'https://GitLab.Classmoji.io/'],
  ])(
    'says GITLAB_CLASSMOJI_WEBHOOK_URL is not set for gitlab.classmoji.io when it is %s',
    async (_label, value, host) => {
      if (value === undefined) delete process.env.GITLAB_CLASSMOJI_WEBHOOK_URL;
      else process.env.GITLAB_CLASSMOJI_WEBHOOK_URL = value;
      // The default Gitlab's URL is still set: it is never used in its place.
      instanceRows({ ...TWO_INSTANCES, [CLASSMOJI_INSTANCE]: host });
      classroomFindManyMock.mockResolvedValue([
        {
          git_namespace: 'school/cs1',
          git_organization: { provider: 'GITLAB', gitlab_instance_id: CLASSMOJI_INSTANCE },
          git_repos: [{ name: 'lab-1-ada' }],
        },
      ]);

      await expect(svc.checkHealth(CLASSMOJI_INSTANCE)).resolves.toEqual({
        // Gitlab itself answered; what is missing is on Classmoji's side.
        reachable: true,
        error: 'GITLAB_CLASSMOJI_WEBHOOK_URL is not set',
        projectsChecked: 0,
        missingHooks: 0,
        failingHooks: 0,
        examples: [],
      });
      // With no URL to compare a hook with, no project is asked about one.
      expect(classroomFindManyMock).not.toHaveBeenCalled();
      expect(getClassmojiHookStatus).not.toHaveBeenCalled();
    }
  );

  it('checks the hooks of an instance that has an endpoint, against that endpoint’s URL', async () => {
    classroomFindManyMock.mockResolvedValue([
      {
        git_namespace: 'school/cs1',
        git_organization: { provider: 'GITLAB', gitlab_instance_id: CLASSMOJI_INSTANCE },
        git_repos: [{ name: 'lab-1-ada' }, { name: 'lab-1-grace' }],
      },
    ]);
    getClassmojiHookStatus.mockResolvedValueOnce('ok').mockResolvedValueOnce('missing');

    const health = await svc.checkHealth(CLASSMOJI_INSTANCE);

    expect(health).toMatchObject({
      reachable: true,
      error: null,
      projectsChecked: 2,
      missingHooks: 1,
      failingHooks: 0,
    });
    expect(health.examples).toEqual(['school/cs1/projects/lab-1-grace (missing)']);
    expect(getClassmojiHookStatus).toHaveBeenCalledWith(
      'school/cs1/projects',
      'lab-1-ada',
      CLASSMOJI_URL
    );
  });

  it('still reports an unreachable Gitlab as such, endpoint or not', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 502 }))
    );

    const health = await svc.checkHealth(SCHOOL_INSTANCE);

    expect(health.reachable).toBe(false);
    expect(health.error).toMatch(/couldn't reach a Gitlab/);
    expect(classroomFindManyMock).not.toHaveBeenCalled();
  });

  it('reports an instance that does not exist', async () => {
    await expect(svc.checkHealth('gone')).resolves.toMatchObject({
      reachable: false,
      error: 'Instance not found',
    });
  });
});

describe('defaultHost', () => {
  it('reads GITLAB_ISSUER / GITLAB_URL, else gitlab.com', () => {
    expect(svc.defaultHost()).toBe('https://gitlab.com');
    process.env.GITLAB_URL = 'https://gitlab.internal.example.com/';
    expect(svc.defaultHost()).toBe('https://gitlab.internal.example.com');
  });
});

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '192.168.0.1',
    '100.64.0.1',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::7f00:1',
    '64:ff9b::7f00:1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::1',
    '2002:7f00:1::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
  ])('refuses %s', address => {
    expect(svc.isPrivateAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808'])(
    'allows %s',
    address => {
      expect(svc.isPrivateAddress(address)).toBe(false);
    }
  );
});

describe('webhookSecret', () => {
  it('differs per instance and is stable', () => {
    process.env.GITLAB_WEBHOOK_SECRET = 'shared';
    const a = svc.webhookSecret('11111111-1111-1111-1111-111111111111');
    const b = svc.webhookSecret('22222222-2222-2222-2222-222222222222');
    const d = svc.webhookSecret(null);
    expect(a).not.toBe(b);
    expect(a).not.toBe(d);
    expect(a).not.toBe('shared');
    expect(svc.webhookSecret('11111111-1111-1111-1111-111111111111')).toBe(a);
    delete process.env.GITLAB_WEBHOOK_SECRET;
    expect(svc.webhookSecret(null)).toBeNull();
  });
});

describe('isGitlabOAuthConfig', () => {
  it('accepts a Gitlab whose issuer is another address (stale or internal external_url)', () => {
    expect(
      svc.isGitlabOAuthConfig({
        issuer: 'https://classmoji-gitlab-staging.fly.dev',
        authorization_endpoint: 'https://gitlab.classmoji.io/oauth/authorize',
        token_endpoint: 'https://gitlab.classmoji.io/oauth/token',
      } as Parameters<typeof svc.isGitlabOAuthConfig>[0])
    ).toBe(true);
  });

  it('accepts a Gitlab served under a path', () => {
    expect(
      svc.isGitlabOAuthConfig({
        authorization_endpoint: 'https://school.edu/gitlab/oauth/authorize',
        token_endpoint: 'https://school.edu/gitlab/oauth/token',
      })
    ).toBe(true);
  });

  it('refuses another OpenID provider', () => {
    expect(
      svc.isGitlabOAuthConfig({
        authorization_endpoint: 'https://accounts.example.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.example.com/token',
      })
    ).toBe(false);
  });

  it('refuses a configuration without endpoints', () => {
    expect(svc.isGitlabOAuthConfig({})).toBe(false);
    expect(svc.isGitlabOAuthConfig({ authorization_endpoint: 'not a url' })).toBe(false);
  });
});
