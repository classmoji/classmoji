import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const findUniqueMock = vi.fn();
const updateManyMock = vi.fn();
const classroomFindManyMock = vi.fn();
const getClassmojiHookStatus = vi.fn();
vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitLabInstance: {
      findUnique: (...a: unknown[]) => findUniqueMock(...a),
      updateMany: (...a: unknown[]) => updateManyMock(...a),
    },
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
  'WEBAPP_URL',
] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  findUniqueMock.mockReset();
  updateManyMock.mockReset();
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
const WEBAPP_URL = 'https://app.classmoji.example';
const RECEIVER_URL = /^https:\/\/app\.classmoji\.example\/api\/webhooks\/gitlab\/([0-9a-f]{32})$/;
const CLASSMOJI_INSTANCE = 'inst-classmoji';
const SCHOOL_INSTANCE = 'inst-school';

interface InstanceRow {
  id: string;
  host: string;
  approved_at: Date | null;
  disabled_at: Date | null;
  webhook_id: string | null;
  webhook_signing_token: string | null;
  webhook_signed_delivery_at: Date | null;
  webhook_signatures_required_at: Date | null;
}
/** The mocked `gitlab_instances` table, by id. */
let table: Record<string, InstanceRow>;

/**
 * Fill the mocked table: an approved, enabled instance per id, at that host.
 * `findUnique` answers by any of the unique columns, `updateMany` by the id
 * plus columns that must hold the given value (null: still unset) or, for
 * `{ not: null }`, any value.
 */
const instanceRows = (rows: Record<string, string>) => {
  table = Object.fromEntries(
    Object.entries(rows).map(([id, host]) => [
      id,
      {
        id,
        host,
        approved_at: new Date('2026-01-01'),
        disabled_at: null,
        webhook_id: null,
        webhook_signing_token: null,
        webhook_signed_delivery_at: null,
        webhook_signatures_required_at: null,
      },
    ])
  );
  findUniqueMock.mockImplementation(
    async ({ where }: { where: { id?: string; webhook_id?: string; host?: string } }) => {
      const row = Object.values(table).find(
        r =>
          (where.id !== undefined && r.id === where.id) ||
          (where.webhook_id !== undefined && r.webhook_id === where.webhook_id) ||
          (where.host !== undefined && r.host === where.host)
      );
      return row ? { ...row } : null;
    }
  );
  updateManyMock.mockImplementation(
    async ({ where, data }: { where: Record<string, unknown>; data: Partial<InstanceRow> }) => {
      const row = table[where.id as string];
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
};
const TWO_INSTANCES = {
  [CLASSMOJI_INSTANCE]: 'https://gitlab.classmoji.io',
  [SCHOOL_INSTANCE]: 'https://gitlab.school.edu',
};

describe('webhookUrl', () => {
  beforeEach(() => {
    process.env.GITLAB_WEBHOOK_URL = `${DEFAULT_URL}//`;
    process.env.GITLAB_CLASSMOJI_WEBHOOK_URL = `${CLASSMOJI_URL}/`;
    process.env.GITLAB_WEBHOOK_SECRET = 'root-secret';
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

  it('is the web app’s receiver for any other instance, at a URL of its own', async () => {
    process.env.WEBAPP_URL = `${WEBAPP_URL}//`;

    const url = await svc.webhookUrl(SCHOOL_INSTANCE);

    expect(url).toMatch(RECEIVER_URL);
    expect(url).toBe(`${WEBAPP_URL}/api/webhooks/gitlab/${table[SCHOOL_INSTANCE].webhook_id}`);
    // The same address every time it is asked.
    await expect(svc.webhookUrl(SCHOOL_INSTANCE)).resolves.toBe(url);
  });

  it('is null for any other instance when WEBAPP_URL is unset, even with both endpoint URLs set', async () => {
    await expect(svc.webhookUrl(SCHOOL_INSTANCE)).resolves.toBeNull();
    process.env.WEBAPP_URL = '';
    await expect(svc.webhookUrl(SCHOOL_INSTANCE)).resolves.toBeNull();
    // No receiver is made for an address that cannot be built.
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(table[SCHOOL_INSTANCE].webhook_id).toBeNull();
  });

  it.each([
    ['a subdomain of it', 'https://evil.gitlab.classmoji.io'],
    ['a host that only starts with it', 'https://gitlab.classmoji.io.evil.example'],
    ['it on another port', 'https://gitlab.classmoji.io:8443'],
  ])(
    'is never a Trigger.dev endpoint for an instance whose host is %s: null, or its own receiver',
    async (_label, host) => {
      instanceRows({ other: host });
      await expect(svc.webhookUrl('other')).resolves.toBeNull();

      process.env.WEBAPP_URL = WEBAPP_URL;
      const url = await svc.webhookUrl('other');
      expect(url).toMatch(RECEIVER_URL);
      expect(url).not.toBe(CLASSMOJI_URL);
      expect(url).not.toBe(DEFAULT_URL);
    }
  );

  it.each([
    ['gitlab.com', undefined, 'https://gitlab.com'],
    [
      'a self-hosted default (GITLAB_URL)',
      'https://git.school.example',
      'https://git.school.example',
    ],
  ])(
    'is null for an instance row whose host is the default instance’s (%s), WEBAPP_URL set or not',
    async (_label, gitlabUrl, host) => {
      if (gitlabUrl) process.env.GITLAB_URL = gitlabUrl;
      instanceRows({ other: host });

      await expect(svc.webhookUrl('other')).resolves.toBeNull();
      process.env.WEBAPP_URL = WEBAPP_URL;
      await expect(svc.webhookUrl('other')).resolves.toBeNull();
      await expect(svc.webhookTarget('other')).resolves.toBeNull();

      // It is not a separate Gitlab: no receiver is made for it, and the
      // default instance keeps its endpoint.
      expect(updateManyMock).not.toHaveBeenCalled();
      expect(table.other.webhook_id).toBeNull();
      await expect(svc.webhookUrl(null)).resolves.toBe(DEFAULT_URL);
    }
  );

  it('is null for every instance without GITLAB_WEBHOOK_SECRET: a hook with no token is not registered', async () => {
    process.env.WEBAPP_URL = WEBAPP_URL;
    delete process.env.GITLAB_WEBHOOK_SECRET;

    await expect(svc.webhookUrl(null)).resolves.toBeNull();
    await expect(svc.webhookUrl(CLASSMOJI_INSTANCE)).resolves.toBeNull();
    await expect(svc.webhookUrl(SCHOOL_INSTANCE)).resolves.toBeNull();
    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(updateManyMock).not.toHaveBeenCalled();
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

    // With the web app's address known it is treated as any other instance:
    // a receiver of its own, never GITLAB_CLASSMOJI_WEBHOOK_URL.
    process.env.WEBAPP_URL = WEBAPP_URL;
    await expect(svc.webhookUrl(CLASSMOJI_INSTANCE)).resolves.toBeNull();
    expect(updateManyMock).not.toHaveBeenCalled();
  });
});

describe('webhookTarget', () => {
  beforeEach(() => {
    process.env.GITLAB_WEBHOOK_URL = DEFAULT_URL;
    process.env.GITLAB_CLASSMOJI_WEBHOOK_URL = CLASSMOJI_URL;
    process.env.GITLAB_WEBHOOK_SECRET = 'root-secret';
    process.env.WEBAPP_URL = WEBAPP_URL;
    instanceRows({ ...TWO_INSTANCES, 'inst-other': 'https://git.other.edu' });
  });

  it('is the Trigger.dev endpoint, the instance’s token and no signing token for the default instance', async () => {
    await expect(svc.webhookTarget(null)).resolves.toEqual({
      url: DEFAULT_URL,
      token: svc.webhookSecret(null),
      signingToken: null,
    });
    // Env-configured: no row is read, and no receiver is made.
    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it('is its Trigger.dev endpoint, its own token and no signing token for gitlab.classmoji.io', async () => {
    await expect(svc.webhookTarget(CLASSMOJI_INSTANCE)).resolves.toEqual({
      url: CLASSMOJI_URL,
      token: svc.webhookSecret(CLASSMOJI_INSTANCE),
      signingToken: null,
    });
    // An endpoint checks the token only: it gets no receiver on the web app.
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(table[CLASSMOJI_INSTANCE].webhook_id).toBeNull();
  });

  it('is the web app’s receiver, the instance’s own token and a signing token for a school’s Gitlab', async () => {
    const target = await svc.webhookTarget(SCHOOL_INSTANCE);

    const row = table[SCHOOL_INSTANCE];
    expect(row.webhook_id).toMatch(/^[0-9a-f]{32}$/);
    expect(target).toEqual({
      url: `${WEBAPP_URL}/api/webhooks/gitlab/${row.webhook_id}`,
      token: svc.webhookSecret(SCHOOL_INSTANCE),
      signingToken: expect.stringMatching(/^whsec_[A-Za-z0-9+/]{43}=$/),
    });
    // The form Gitlab takes: `whsec_` and the base64 of 32 bytes.
    expect(Buffer.from((target?.signingToken ?? '').slice(6), 'base64')).toHaveLength(32);
    // Never the root secret, in the token or the URL.
    expect(JSON.stringify(target)).not.toContain('root-secret');
  });

  it('stores the signing token encrypted, and the id in the clear', async () => {
    const target = await svc.webhookTarget(SCHOOL_INSTANCE);

    const stored = table[SCHOOL_INSTANCE].webhook_signing_token ?? '';
    expect(stored).not.toContain(target?.signingToken);
    expect(stored).not.toContain('whsec_');
    expect(svc.decryptSecret(stored)).toBe(target?.signingToken);
    expect(target?.url.endsWith(`/${table[SCHOOL_INSTANCE].webhook_id}`)).toBe(true);
  });

  it('creates the id and signing token once: every later call returns the same pair', async () => {
    const first = await svc.webhookTarget(SCHOOL_INSTANCE);
    const second = await svc.webhookTarget(SCHOOL_INSTANCE);
    const third = await svc.webhookTarget(SCHOOL_INSTANCE);

    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(updateManyMock).toHaveBeenCalledTimes(1);
  });

  it('writes the pair only where none is set yet, so two callers at once end with the same one', async () => {
    const [a, b] = await Promise.all([
      svc.webhookTarget(SCHOOL_INSTANCE),
      svc.webhookTarget(SCHOOL_INSTANCE),
    ]);

    expect(a).not.toBeNull();
    expect(b).toEqual(a);
    for (const [args] of updateManyMock.mock.calls) {
      expect(args.where).toEqual({ id: SCHOOL_INSTANCE, webhook_id: null });
    }
    // Whoever wrote second changed nothing.
    expect(a?.url).toBe(`${WEBAPP_URL}/api/webhooks/gitlab/${table[SCHOOL_INSTANCE].webhook_id}`);
  });

  it('gives each school’s Gitlab its own id, token and signing token', async () => {
    const school = await svc.webhookTarget(SCHOOL_INSTANCE);
    const other = await svc.webhookTarget('inst-other');

    expect(other?.url).toMatch(RECEIVER_URL);
    expect(other?.url).not.toBe(school?.url);
    expect(other?.token).not.toBe(school?.token);
    expect(other?.signingToken).not.toBe(school?.signingToken);
  });

  it('is null, not a throw, for an instance that no longer exists, and makes nothing', async () => {
    await expect(svc.webhookTarget('gone')).resolves.toBeNull();
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it.each([
    ['GITLAB_WEBHOOK_SECRET', [null, CLASSMOJI_INSTANCE, SCHOOL_INSTANCE]],
    ['GITLAB_WEBHOOK_URL', [null]],
    ['GITLAB_CLASSMOJI_WEBHOOK_URL', [CLASSMOJI_INSTANCE]],
    ['WEBAPP_URL', [SCHOOL_INSTANCE]],
  ] as const)(
    'without %s is null for exactly the instances that need it',
    async (name, affected) => {
      delete process.env[name];

      for (const id of [null, CLASSMOJI_INSTANCE, SCHOOL_INSTANCE]) {
        const target = await svc.webhookTarget(id);
        if ((affected as readonly (string | null)[]).includes(id))
          expect(target, String(id)).toBeNull();
        else expect(target, String(id)).not.toBeNull();
      }
    }
  );

  it('webhookUrl is the target’s URL', async () => {
    for (const id of [null, CLASSMOJI_INSTANCE, SCHOOL_INSTANCE, 'gone']) {
      await expect(svc.webhookUrl(id)).resolves.toBe((await svc.webhookTarget(id))?.url ?? null);
    }
  });
});

describe('findWebhookReceiver', () => {
  let webhookId: string;
  let signingToken: string;

  beforeEach(async () => {
    process.env.GITLAB_WEBHOOK_SECRET = 'root-secret';
    process.env.WEBAPP_URL = WEBAPP_URL;
    instanceRows({ ...TWO_INSTANCES, 'inst-other': 'https://git.other.edu' });
    const target = await svc.webhookTarget(SCHOOL_INSTANCE);
    webhookId = table[SCHOOL_INSTANCE].webhook_id ?? '';
    signingToken = target?.signingToken ?? '';
    findUniqueMock.mockClear();
  });

  it('is the instance whose receiver URL carries the id, with what a delivery is checked against', async () => {
    await expect(svc.findWebhookReceiver(webhookId)).resolves.toEqual({
      instanceId: SCHOOL_INSTANCE,
      host: 'https://gitlab.school.edu',
      token: svc.webhookSecret(SCHOOL_INSTANCE),
      signingToken,
      signaturesRequired: false,
      signedDeliverySeen: false,
    });
    expect(findUniqueMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { webhook_id: webhookId } })
    );
  });

  it('holds exactly the token and signing token the instance’s hooks were created with', async () => {
    const target = await svc.webhookTarget(SCHOOL_INSTANCE);
    const receiver = await svc.findWebhookReceiver(webhookId);

    expect(target?.url).toBe(`${WEBAPP_URL}/api/webhooks/gitlab/${webhookId}`);
    expect(receiver?.token).toBe(target?.token);
    expect(receiver?.signingToken).toBe(target?.signingToken);
  });

  it('gives the host normalized, however it was stored', async () => {
    table[SCHOOL_INSTANCE].host = 'https://GitLab.School.edu/';

    await expect(svc.findWebhookReceiver(webhookId)).resolves.toMatchObject({
      host: 'https://gitlab.school.edu',
    });
  });

  it('says a signed delivery was seen once one is noted, and not that signatures are required', async () => {
    await svc.noteSignedDelivery(SCHOOL_INSTANCE);

    await expect(svc.findWebhookReceiver(webhookId)).resolves.toMatchObject({
      signedDeliverySeen: true,
      signaturesRequired: false,
    });
  });

  it('says signatures are required once they are', async () => {
    await svc.noteSignedDelivery(SCHOOL_INSTANCE);
    await svc.requireWebhookSignatures(SCHOOL_INSTANCE);

    await expect(svc.findWebhookReceiver(webhookId)).resolves.toMatchObject({
      signaturesRequired: true,
      signedDeliverySeen: true,
    });
  });

  it('does not say signatures are required of a Gitlab no signed delivery came from', async () => {
    await svc.requireWebhookSignatures(SCHOOL_INSTANCE);

    await expect(svc.findWebhookReceiver(webhookId)).resolves.toMatchObject({
      signaturesRequired: false,
      signedDeliverySeen: false,
    });
  });

  it('is null for an id no instance has', async () => {
    await expect(svc.findWebhookReceiver('0'.repeat(32))).resolves.toBeNull();
  });

  it('is null for an instance pending approval', async () => {
    table[SCHOOL_INSTANCE].approved_at = null;

    await expect(svc.findWebhookReceiver(webhookId)).resolves.toBeNull();
  });

  it('is null for a disabled instance', async () => {
    table[SCHOOL_INSTANCE].disabled_at = new Date('2026-06-01');

    await expect(svc.findWebhookReceiver(webhookId)).resolves.toBeNull();
  });

  it('is null for an instance with an id and no signing token', async () => {
    table[SCHOOL_INSTANCE].webhook_signing_token = null;

    await expect(svc.findWebhookReceiver(webhookId)).resolves.toBeNull();
  });

  it('is null without GITLAB_WEBHOOK_SECRET: there is no token to check a delivery against', async () => {
    delete process.env.GITLAB_WEBHOOK_SECRET;

    await expect(svc.findWebhookReceiver(webhookId)).resolves.toBeNull();
  });

  it.each([
    ['empty', ''],
    ['one character short', 'a'.repeat(31)],
    ['one character long', 'a'.repeat(33)],
    ['uppercase hex', 'A'.repeat(32)],
    ['not hex', 'g'.repeat(32)],
    ['a uuid', '3f1c2b9e-8a7d-4c1e-9b2a-5d6e7f8a9b0c'],
    ['an instance id', SCHOOL_INSTANCE],
    ['a path', '../../admin'],
    ['the id followed by a newline', `${'a'.repeat(32)}\n`],
  ])('is null for a malformed id (%s), without a lookup', async (_label, id) => {
    await expect(svc.findWebhookReceiver(id)).resolves.toBeNull();
    expect(findUniqueMock).not.toHaveBeenCalled();
  });

  it('does not find an instance by its own id', async () => {
    // Even one that happens to look like a webhook id.
    const id = 'ab'.repeat(16);
    instanceRows({ [id]: 'https://git.sneaky.edu' });

    await expect(svc.findWebhookReceiver(id)).resolves.toBeNull();
  });
});

describe('noteSignedDelivery', () => {
  beforeEach(() => {
    instanceRows(TWO_INSTANCES);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T04:40:00.000Z'));
    return () => {
      vi.useRealTimers();
    };
  });

  it('marks the instance, and only it, as of now', async () => {
    await svc.noteSignedDelivery(SCHOOL_INSTANCE);

    expect(table[SCHOOL_INSTANCE].webhook_signed_delivery_at).toEqual(
      new Date('2026-12-24T04:40:00.000Z')
    );
    expect(table[CLASSMOJI_INSTANCE].webhook_signed_delivery_at).toBeNull();
    // Seeing one does not by itself require them.
    expect(table[SCHOOL_INSTANCE].webhook_signatures_required_at).toBeNull();
  });

  it('keeps the first date when noted again', async () => {
    await svc.noteSignedDelivery(SCHOOL_INSTANCE);
    vi.setSystemTime(new Date('2026-12-25T04:40:00.000Z'));
    await svc.noteSignedDelivery(SCHOOL_INSTANCE);

    expect(table[SCHOOL_INSTANCE].webhook_signed_delivery_at).toEqual(
      new Date('2026-12-24T04:40:00.000Z')
    );
    for (const [args] of updateManyMock.mock.calls) {
      expect(args.where).toEqual({ id: SCHOOL_INSTANCE, webhook_signed_delivery_at: null });
    }
  });

  it('does nothing, without throwing, for an instance that does not exist', async () => {
    await expect(svc.noteSignedDelivery('gone')).resolves.toBeUndefined();
  });
});

describe('requireWebhookSignatures', () => {
  beforeEach(() => {
    instanceRows(TWO_INSTANCES);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T04:40:00.000Z'));
    return () => {
      vi.useRealTimers();
    };
  });

  it('marks an instance that delivered signed, and only it, as of now', async () => {
    await svc.noteSignedDelivery(SCHOOL_INSTANCE);
    vi.setSystemTime(new Date('2026-12-24T05:00:00.000Z'));

    await svc.requireWebhookSignatures(SCHOOL_INSTANCE);

    expect(table[SCHOOL_INSTANCE].webhook_signatures_required_at).toEqual(
      new Date('2026-12-24T05:00:00.000Z')
    );
    expect(table[CLASSMOJI_INSTANCE].webhook_signatures_required_at).toBeNull();
  });

  it('does not mark an instance no signed delivery came from: its version alone is no proof', async () => {
    await svc.requireWebhookSignatures(SCHOOL_INSTANCE);

    expect(table[SCHOOL_INSTANCE].webhook_signatures_required_at).toBeNull();
    expect(updateManyMock).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: SCHOOL_INSTANCE,
        webhook_signatures_required_at: null,
        webhook_signed_delivery_at: { not: null },
      },
      data: { webhook_signatures_required_at: new Date('2026-12-24T04:40:00.000Z') },
    });
  });

  it('marks it on a later call, once a signed delivery has come', async () => {
    await svc.requireWebhookSignatures(SCHOOL_INSTANCE);
    await svc.noteSignedDelivery(SCHOOL_INSTANCE);
    await svc.requireWebhookSignatures(SCHOOL_INSTANCE);

    expect(table[SCHOOL_INSTANCE].webhook_signatures_required_at).not.toBeNull();
  });

  it('is not marked by another instance’s signed delivery', async () => {
    await svc.noteSignedDelivery(CLASSMOJI_INSTANCE);
    await svc.requireWebhookSignatures(SCHOOL_INSTANCE);

    expect(table[SCHOOL_INSTANCE].webhook_signatures_required_at).toBeNull();
  });

  it('keeps the first date when asked again', async () => {
    await svc.noteSignedDelivery(SCHOOL_INSTANCE);
    await svc.requireWebhookSignatures(SCHOOL_INSTANCE);
    vi.setSystemTime(new Date('2026-12-25T04:40:00.000Z'));
    await svc.requireWebhookSignatures(SCHOOL_INSTANCE);

    expect(table[SCHOOL_INSTANCE].webhook_signatures_required_at).toEqual(
      new Date('2026-12-24T04:40:00.000Z')
    );
  });

  it('does nothing, without throwing, for an instance that does not exist', async () => {
    await expect(svc.requireWebhookSignatures('gone')).resolves.toBeUndefined();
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

  it('every instance with an endpoint URL has exactly the endpoint that accepts its host', async () => {
    process.env.GITLAB_WEBHOOK_URL = DEFAULT_URL;
    process.env.GITLAB_CLASSMOJI_WEBHOOK_URL = CLASSMOJI_URL;
    process.env.GITLAB_WEBHOOK_SECRET = 'root-secret';
    process.env.WEBAPP_URL = WEBAPP_URL;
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
    // ...and an instance no endpoint accepts delivers to neither of them.
    const school = await svc.webhookUrl(SCHOOL_INSTANCE);
    expect(school).toMatch(RECEIVER_URL);
    expect([DEFAULT_URL, CLASSMOJI_URL]).not.toContain(school);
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
    process.env.GITLAB_WEBHOOK_SECRET = 'root-secret';
    instanceRows(TWO_INSTANCES);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => openid(new URL(String(input)).origin))
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('checks a school Gitlab’s hooks against its own receiver on the web app', async () => {
    process.env.WEBAPP_URL = WEBAPP_URL;
    classroomFindManyMock.mockResolvedValue([
      {
        git_namespace: 'school/cs1',
        git_organization: { provider: 'GITLAB', gitlab_instance_id: SCHOOL_INSTANCE },
        git_repos: [{ name: 'lab-1-ada' }, { name: 'lab-1-grace' }],
      },
    ]);
    getClassmojiHookStatus.mockResolvedValueOnce('ok').mockResolvedValueOnce('failing');

    const health = await svc.checkHealth(SCHOOL_INSTANCE);

    expect(health).toEqual({
      reachable: true,
      error: null,
      projectsChecked: 2,
      missingHooks: 0,
      failingHooks: 1,
      examples: ['school/cs1/projects/lab-1-grace (failing)'],
    });
    expect(getClassmojiHookStatus).toHaveBeenCalledWith(
      'school/cs1/projects',
      'lab-1-ada',
      `${WEBAPP_URL}/api/webhooks/gitlab/${table[SCHOOL_INSTANCE].webhook_id}`
    );
  });

  it('says WEBAPP_URL is not set for a school Gitlab when it is, and checks no hooks', async () => {
    classroomFindManyMock.mockResolvedValue([
      {
        git_namespace: 'school/cs1',
        git_organization: { provider: 'GITLAB', gitlab_instance_id: SCHOOL_INSTANCE },
        git_repos: [{ name: 'lab-1-ada' }],
      },
    ]);

    await expect(svc.checkHealth(SCHOOL_INSTANCE)).resolves.toEqual({
      // Gitlab itself answered; what is missing is on Classmoji's side.
      reachable: true,
      error: 'WEBAPP_URL is not set',
      projectsChecked: 0,
      missingHooks: 0,
      failingHooks: 0,
      examples: [],
    });
    // With no URL to compare a hook with, no project is asked about one.
    expect(classroomFindManyMock).not.toHaveBeenCalled();
    expect(getClassmojiHookStatus).not.toHaveBeenCalled();
  });

  it.each([
    ['a school Gitlab', SCHOOL_INSTANCE],
    ['gitlab.classmoji.io', CLASSMOJI_INSTANCE],
  ])(
    'says GITLAB_WEBHOOK_SECRET is not set for %s when it is, whatever else is missing',
    async (_label, instanceId) => {
      delete process.env.GITLAB_WEBHOOK_SECRET;
      delete process.env.GITLAB_CLASSMOJI_WEBHOOK_URL;

      await expect(svc.checkHealth(instanceId)).resolves.toEqual({
        reachable: true,
        error: 'GITLAB_WEBHOOK_SECRET is not set',
        projectsChecked: 0,
        missingHooks: 0,
        failingHooks: 0,
        examples: [],
      });
      expect(classroomFindManyMock).not.toHaveBeenCalled();
      expect(getClassmojiHookStatus).not.toHaveBeenCalled();
    }
  );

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
