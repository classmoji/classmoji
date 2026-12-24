import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Every LTI route and an account that is not set up yet: one with registration
 * left to do (no confirmed address, or no name) and one with no Github or
 * Gitlab account. The root loader sends neither away from an LTI screen, since
 * that would drop the launch it holds; each route decides what the person
 * needs, as listed here. A new LTI route fails until it is added.
 *
 * No route asks for a git account: the page a launch opens decides that.
 */

const LTI_ROUTES: Record<string, { registration: 'asks' | 'no'; why: string }> = {
  'lti.bind': { registration: 'asks', why: 'links a course to a class its owner answers for' },
  'lti.deep-link': { registration: 'asks', why: 'lists a class’s items and drafts' },
  'lti.deep-link-response': { registration: 'asks', why: 'the picker’s gate again' },
  'lti.deep-link-finish': { registration: 'asks', why: 'the picker’s gate, for who picked' },
  'lti.continue-as': {
    registration: 'no',
    why: 'signs this account out and opens the launch as the LMS learner',
  },
  'lti.join': { registration: 'no', why: 'the launch’s own linked account, never this session' },
  'lti.link': {
    registration: 'no',
    why: 'reads the link session only; its own steps confirm the address before linking',
  },
  'lti.notice': { registration: 'no', why: 'fixed text' },
  'lti.launch': { registration: 'no', why: 'the LMS’s post' },
  'lti.login': { registration: 'no', why: 'the LMS’s initiation' },
  'lti.jwks[.]json': { registration: 'no', why: 'public keys' },
  'lti.resume': { registration: 'no', why: 'carries a launch to its new tab' },
  'lti.confirm': { registration: 'no', why: 'answers the launch’s own question' },
  'lti.frame-check': { registration: 'no', why: 'checks the frame’s cookie' },
  'lti.embed': { registration: 'no', why: 'its course link’s launch session' },
  'lti.report': { registration: 'no', why: 'the launch session’s own pairing' },
};

const getAuthSession = vi.fn();
const findUser = vi.fn();

vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({
    user: { findUnique: (...a: unknown[]) => findUser(...a) },
    account: { count: async () => 0 },
  }),
}));
vi.mock('@classmoji/auth/server', () => ({
  inLaunchFrame: async () => false,
  auth: { api: { getSession: async () => null } },
  getAuthSession: (...a: unknown[]) => getAuthSession(...a),
  frameCookieMiddleware: vi.fn(),
}));
vi.mock('@classmoji/auth/secret', () => ({ COOKIE_DOMAIN: null }));
vi.mock('@classmoji/services', () => ({
  GitHubProvider: { getUserOctokit: vi.fn() },
  ClassmojiService: {
    entitlement: { isQuizRuntimeConfigured: () => false },
    subscription: { getCurrent: async () => null },
    askMojiSession: { askMojiAvailable: async () => false },
  },
}));
vi.mock('@classmoji/ui-components', () => ({
  CalloutProvider: () => null,
  CalloutSlot: () => null,
}));
vi.mock('~/components/features/operations/OperationProgress', () => ({ default: () => null }));
vi.mock('~/components/ErrorBoundary', () => ({ default: () => null }));
vi.mock('~/components/features/admin/ImpersonationBanner', () => ({ default: () => null }));
vi.mock('~/components/layout/NavigationProgress', () => ({ default: () => null }));
vi.mock('~/hooks', () => ({ useNotifiedFetcher: vi.fn(), useDarkMode: vi.fn() }));
vi.mock('~/store', () => ({ default: vi.fn() }));
vi.mock('~/utils/sentry.client', () => ({ captureRouteError: vi.fn(), setSentryUser: vi.fn() }));

const { loader } = await import('../root.tsx');
const { routerArgs } = await import('./support/routerUrl.ts');

const ROUTES = resolve(dirname(fileURLToPath(import.meta.url)), '../routes');
const dirs = readdirSync(ROUTES).filter(name => name.startsWith('lti.'));
const pathOf = (dir: string) => `/${dir.replace('[.]', '#').replace('.', '/').replace('#', '.')}`;

const ACCOUNT = {
  id: 'u1',
  name: 'Pat Email',
  email: 'pat@example.test',
  emailVerified: true,
  accounts: [],
  classroom_memberships: [],
};
const ACCOUNTS = {
  'no git account': ACCOUNT,
  'an unconfirmed address': { ...ACCOUNT, emailVerified: false },
  'no address': { ...ACCOUNT, email: null },
  'no name': { ...ACCOUNT, name: ' ' },
};

const sentTo = async (path: string) => {
  const result = await Promise.resolve(
    loader(routerArgs(`http://localhost${path}`) as unknown as Parameters<typeof loader>[0])
  ).catch(e => e);
  if (result instanceof Error) throw result;
  return result instanceof Response ? result.headers.get('Location') : null;
};

beforeEach(() => {
  getAuthSession.mockResolvedValue({ userId: 'u1', session: { session: {} } });
});

describe('LTI routes for an account that is not set up', () => {
  it('lists every LTI route, and none that is gone', () => {
    expect([...dirs].sort()).toEqual(Object.keys(LTI_ROUTES).sort());
  });

  describe.each(Object.entries(ACCOUNTS))('%s', (_label, account) => {
    beforeEach(() => findUser.mockResolvedValue(account));

    it.each(dirs)('%s is not sent away by the root loader', async dir => {
      expect(await sentTo(`${pathOf(dir)}?state=s1`)).toBeNull();
    });

    it('is sent to its setup step from other pages, and from a path that only looks alike', async () => {
      const step = account === ACCOUNT ? '/select-organization' : '/registration';
      expect(await sentTo('/admin/web-dev/dashboard')).toMatch(new RegExp(`^${step}`));
      expect(await sentTo('/ltix')).toMatch(new RegExp(`^${step}`));
    });
  });

  // What each does is in ltiLinkScreen.test.tsx and lti.deep-link's deepLink.test.ts.
  it('asks for registration exactly where the list says', () => {
    const asks = dirs.filter(dir => {
      const file = readdirSync(resolve(ROUTES, dir)).find(name => /^route\.tsx?$/.test(name))!;
      return /(needsRegistration|deepLinkGate)\(/.test(
        readFileSync(resolve(ROUTES, dir, file), 'utf8')
      );
    });
    expect(asks.sort()).toEqual(
      Object.keys(LTI_ROUTES)
        .filter(dir => LTI_ROUTES[dir]!.registration === 'asks')
        .sort()
    );
  });
});
