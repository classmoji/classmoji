/**
 * The ingest token committed into student workflows lives a year. Inside a
 * deployed task that holds a run token (TRIGGER_RUN_TOKEN), the Trigger.dev SDK
 * has public tokens minted by the server, which refuses lifetimes over 30 days.
 * The token must be signed locally with the environment's secret key instead.
 *
 * The real SDK runs here. Only the network (fetch) and our services are faked,
 * and the SDK is told it runs inside a task the way the worker tells it.
 *
 * Beside it in the workflow goes the repo's report token: the one of the
 * repo's row, or a random one when Classmoji has no row for the repo.
 */
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@trigger.dev/sdk';

const mocks = vi.hoisted(() => ({ generate: vi.fn(), reportTokenFor: vi.fn() }));

vi.mock('@classmoji/database', () => ({ default: () => ({}) }));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    autogradeReport: { reportTokenFor: (...a: unknown[]) => mocks.reportTokenFor(...a) },
  },
  getGitProvider: vi.fn(),
  generateClassroomWorkflow: mocks.generate,
  generateGitlabCi: mocks.generate,
  mintAutogradeReportToken: () => ({ token: 'cmag_random-token', hash: 'random-token-hash' }),
  verifyAutogradeCallbackToken: vi.fn(),
}));

const { buildClassroomWorkflowYaml } = await import('../autograde.ts');

const SECRET_KEY = 'tr_prod_ingestTokenTestKey0123';
const CLAIMS_PATH = '/api/v1/auth/jwt/claims';
const PUBLIC_TOKENS_PATH = '/api/v1/auth/public-tokens';

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Shaped like the run token a deployed task holds; the SDK only decodes it. */
const runToken = () =>
  [
    b64url({ alg: 'HS256', typ: 'run+jwt' }),
    b64url({
      token_use: 'run',
      aud: 'trigger:api',
      exp: Math.floor(Date.now() / 1000) + 3600,
      scopes: ['admin'],
    }),
    'c2lnbmF0dXJl',
  ].join('.');

/** The SDK's global registry: a registered task context means "inside a task". */
const registry = (): Record<string, unknown> => {
  const scope = globalThis as unknown as Record<symbol, Record<string, unknown> | undefined>;
  const key = Symbol.for('dev.trigger.ts.api');
  scope[key] ??= {};
  return scope[key];
};

const ENV_KEYS = [
  'TRIGGER_SECRET_KEY',
  'TRIGGER_RUN_TOKEN',
  'TRIGGER_API_URL',
  'AUTOGRADE_CALLBACK_URL',
] as const;
let savedEnv: Record<string, string | undefined>;
let requests: { path: string; authorization: string | null }[];

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  process.env.TRIGGER_SECRET_KEY = SECRET_KEY;
  process.env.TRIGGER_RUN_TOKEN = runToken();
  delete process.env.TRIGGER_API_URL;
  delete process.env.AUTOGRADE_CALLBACK_URL;
  registry()['task-context'] = {
    ctx: { environment: { type: 'PRODUCTION' }, run: { id: 'run_ingest_token_test' } },
    worker: {},
  };
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requests.push({
        path: url.pathname,
        authorization: new Headers(init?.headers).get('authorization'),
      });
      if (url.pathname === CLAIMS_PATH) return Response.json({ sub: 'env_test', pub: true });
      // What the server answers a public token asked for longer than 30 days.
      return Response.json({ error: 'expirationTime exceeds 30 days' }, { status: 400 });
    })
  );
  mocks.generate.mockReset().mockReturnValue('workflow-yaml');
  mocks.reportTokenFor.mockReset().mockResolvedValue({
    gitRepoId: 'row-ada',
    token: 'cmag_report-token',
    hash: 'report-token-hash',
  });
});

afterEach(() => {
  delete registry()['task-context'];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('the ingest token in a student workflow', () => {
  it('is signed locally with the secret key inside a task that holds a run token', async () => {
    await buildClassroomWorkflowYaml([], 'cs52-26f', 'lab-1-ada', 'GITHUB');

    // No server minting; the one request (the environment's claims) carries the
    // secret key, not the run token.
    expect(requests.map(request => request.path)).not.toContain(PUBLIC_TOKENS_PATH);
    expect(requests).toEqual([{ path: CLAIMS_PATH, authorization: `Bearer ${SECRET_KEY}` }]);

    const { triggerToken } = mocks.generate.mock.calls[0][1] as { triggerToken: string };
    const [header, payload, signature] = triggerToken.split('.');
    expect(
      createHmac('sha256', SECRET_KEY).update(`${header}.${payload}`).digest('base64url')
    ).toBe(signature);
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    expect(claims).toMatchObject({
      sub: 'env_test',
      otu: false,
      scopes: ['trigger:tasks:ingest_autograde_result'],
    });
    expect(claims.exp - claims.iat).toBeGreaterThan(360 * 24 * 60 * 60);
  });

  it('a caller’s own Trigger token is the one written when workflows post to Trigger.dev', async () => {
    const built = await buildClassroomWorkflowYaml(
      [],
      'cs52-26f',
      'lab-1-ada',
      'GITHUB',
      'tr_pat_given'
    );

    expect(requests).toEqual([]);
    expect(mocks.generate.mock.calls[0][1]).toMatchObject({
      triggerUrl: expect.stringMatching(/\/api\/v1\/tasks\/ingest_autograde_result\/trigger$/),
      triggerToken: 'tr_pat_given',
      hmacToken: 'cmag_report-token',
    });
    expect(built.reportToken).toEqual({ gitRepoId: 'row-ada', hash: 'report-token-hash' });
  });

  it('is not minted when workflows post to the web app (AUTOGRADE_CALLBACK_URL)', async () => {
    process.env.AUTOGRADE_CALLBACK_URL = 'https://app.example.test/api/autograde';

    const built = await buildClassroomWorkflowYaml([], 'cs52-26f', 'lab-1-ada', 'GITHUB');

    // No request at all: nothing is minted, by the server or locally.
    expect(requests).toEqual([]);
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(mocks.generate.mock.calls[0][1]).toEqual({
      triggerUrl: 'https://app.example.test/api/autograde',
      // The workflow carries no credential but its own repo's report token.
      triggerToken: null,
      classroomSlug: 'cs52-26f',
      hmacToken: 'cmag_report-token',
    });
    // The caller gets the workflow, and which row to keep the token's hash on:
    // never the token.
    expect(built).toEqual({
      yaml: 'workflow-yaml',
      reportToken: { gitRepoId: 'row-ada', hash: 'report-token-hash' },
    });
  });

  it('is not minted for a caller that passes a token of its own, which is not used either', async () => {
    process.env.AUTOGRADE_CALLBACK_URL = 'https://app.example.test/api/autograde';

    await buildClassroomWorkflowYaml([], 'cs52-26f', 'lab-1-ada', 'GITLAB', 'tr_pat_given');

    expect(requests).toEqual([]);
    expect(mocks.generate.mock.calls[0][1]).toMatchObject({
      triggerUrl: 'https://app.example.test/api/autograde',
      triggerToken: null,
    });
  });

  it('sits beside the report token of the repo’s own row, asked for by classroom and repo name', async () => {
    process.env.AUTOGRADE_CALLBACK_URL = 'https://app.example.test/api/autograde';

    const built = await buildClassroomWorkflowYaml([], 'cs52-26f', 'lab-1-ada');

    expect(mocks.reportTokenFor).toHaveBeenCalledExactlyOnceWith({
      classroomSlug: 'cs52-26f',
      repoName: 'lab-1-ada',
    });
    expect(mocks.generate.mock.calls[0][1]).toMatchObject({ hmacToken: 'cmag_report-token' });
    expect(built.reportToken).toEqual({ gitRepoId: 'row-ada', hash: 'report-token-hash' });
  });

  it('a repo Classmoji has no row for gets a random report token instead, with nothing to store', async () => {
    process.env.AUTOGRADE_CALLBACK_URL = 'https://app.example.test/api/autograde';
    mocks.reportTokenFor.mockResolvedValue(null);

    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const built = await buildClassroomWorkflowYaml([], 'cs52-26f', 'lab-1-nobody', 'GITLAB');

    expect(mocks.generate.mock.calls[0][1]).toMatchObject({ hmacToken: 'cmag_random-token' });
    // No row, so no hash to keep: the random token's hash goes nowhere.
    expect(built).toEqual({ yaml: 'workflow-yaml', reportToken: null });
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      classroomSlug: 'cs52-26f',
      repoName: 'lab-1-nobody',
    });
  });

  it('refuses to mint without the secret key instead of falling back to the run token', async () => {
    delete process.env.TRIGGER_SECRET_KEY;

    await expect(buildClassroomWorkflowYaml([], 'cs52-26f', 'lab-1-ada', 'GITHUB')).rejects.toThrow(
      /TRIGGER_SECRET_KEY/
    );
    expect(requests).toEqual([]);
  });
});
