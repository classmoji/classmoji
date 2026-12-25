/**
 * A fake LTI platform for the launch suites, on a real database: platforms of
 * any kind with their own RSA keys, installs, course links and classrooms,
 * and a browser (`Jar`) that drives `/lti/login` → `/lti/launch` →
 * `/api/auth/lti/continue` through the real handlers and the real exported
 * `auth`. Each suite stands in only the platform keys fetch (`ltiFetchJson`
 * answers from `keysByUrl`), since `ltiFetch` reaches public https only.
 *
 * Every row it makes carries the suite's suffix and is deleted by `cleanup`.
 * Suites run only against a local database that is not the shared dev one.
 */

import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
export const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

export const WEBAPP = 'http://localhost:3000';
process.env.WEBAPP_URL = WEBAPP;
process.env.BETTER_AUTH_SECRET ??= 'lti-launch-flow-test-secret-at-least-32-chars';

export const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
export const ROLE = (r: string) => `http://purl.imsglobal.org/vocab/lis/v2/membership#${r}`;
export const TEST_USER = 'http://purl.imsglobal.org/vocab/lti/system/person#TestUser';
export const UNEXPANDED = '$Canvas.masqueradingUser.userId';

/** Cookies as a browser keeps them: Set-Cookie applied in order. */
export class Jar {
  private cookies = new Map<string, string>();
  take(response: Response) {
    for (const entry of response.headers.getSetCookie()) {
      const [pair] = entry.split(';');
      const at = pair!.indexOf('=');
      const name = pair!.slice(0, at);
      const value = pair!.slice(at + 1);
      if (/;\s*max-age=0/i.test(entry) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }
  set(name: string, value: string) {
    this.cookies.set(name, value);
  }
  get(name: string) {
    return this.cookies.get(name);
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  /** The names of the ticket cookies the jar holds, oldest first. */
  ticketNames() {
    return [...this.cookies.keys()].filter(name => name.startsWith('classmoji.lti_ticket'));
  }
  /** Holds a ticket cookie an earlier launch by `person` (`ticketPerson`) left; its name. */
  async addTicket(person: string) {
    const { ticketCookies } = await import('../lti/cookies.ts');
    const binding = randomBytes(32).toString('base64url');
    const [pair] = ticketCookies(null, { binding, person }).at(-1)!.split(';');
    const [name, value] = pair!.split('=') as [string, string];
    this.cookies.set(name, value);
    return name;
  }
  /** The binding the jar's newest ticket cookie holds, or null. */
  binding() {
    const name = this.ticketNames().at(-1);
    return name ? decodeURIComponent(this.cookies.get(name)!).split('.')[0]! : null;
  }
  /** Another jar holding the same cookies. */
  copy() {
    const jar = new Jar();
    for (const [name, value] of this.cookies) jar.set(name, value);
    return jar;
  }
  /** The session token the jar's session cookie carries, or null. */
  sessionToken() {
    return this.tokenOf('classmoji.session_token');
  }
  /** The session token the jar's frame session cookie carries (a launch inside the LMS frame), or null. */
  frameToken() {
    return this.tokenOf('classmoji.lti_frame_token');
  }
  private tokenOf(name: string) {
    const raw = this.cookies.get(name);
    if (!raw) return null;
    const value = decodeURIComponent(raw);
    return value.slice(0, value.lastIndexOf('.'));
  }
}

export type Kind = 'canvas' | 'coursera';

export interface FakePlatform {
  id: string;
  issuer: string;
  kind: Kind;
  multiTenant: boolean;
  privateKey: KeyLike;
  kid: string;
}

export interface FakeInstall {
  id: string;
  platform: FakePlatform;
  clientId: string;
  deploymentId: string;
  tenant: string | null;
}

export interface LaunchOptions {
  sub?: string;
  roles?: string[];
  aud?: string | string[];
  azp?: string;
  key?: KeyLike;
  name?: string;
  email?: string;
  /** The LTI context id (on Coursera, `ondemand~<course>!~<session>`). */
  contextId?: string;
  deploymentId?: string;
  custom?: Record<string, string>;
  /** Replaces the default product_family_code; `null` leaves the claim out. */
  productFamily?: string | null;
  returnUrl?: string;
  guid?: string;
  targetLinkUri?: string;
  messageType?: string;
  version?: string;
  iat?: number;
  exp?: number;
  nonce?: string;
  /** The grade service claim (AGS), when the launch carries one. */
  ags?: { lineitems?: string; lineitem?: string; scope?: string[] };
  /** The roster service claim's memberships URL (NRPS), when the launch carries one. */
  nrps?: string;
  /**
   * Canvas's LTI 1.1 user id claims (`lti11_legacy_user_id`, `lti1p1.user_id`):
   * by default a Canvas token's first is the login's own hint, as Canvas sends
   * it; `null` leaves it out.
   */
  legacyUserId?: string | null;
  lti1p1UserId?: string;
  /** Claims to drop from the payload. */
  omit?: string[];
}

/** The `login_hint` every fake login carries. */
export const LOGIN_HINT = 'hint';

const DEFAULT_FAMILY: Record<Kind, string | null> = {
  canvas: 'canvas',
  coursera: 'Coursera',
};

export function makeHarness(keysByUrl: Map<string, unknown>) {
  const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const made = {
    users: [] as string[],
    orgs: [] as string[],
    classrooms: [] as string[],
    platforms: [] as string[],
  };

  const mods = async () => {
    const [{ default: getPrisma }, server, handlers, launch, claims, lti] = await Promise.all([
      import('@classmoji/database'),
      import('../server.ts'),
      import('../lti/handlers.ts'),
      import('@classmoji/services/lti-launch'),
      import('@classmoji/services/lti-claims'),
      import('@classmoji/services/lti'),
    ]);
    return { db: getPrisma(), server, handlers, launch, claims, lti };
  };
  let cache: Awaited<ReturnType<typeof mods>> | null = null;
  const m = async () => (cache ??= await mods());

  async function createUser(name = 'Person') {
    const { db } = await m();
    const user = await db.user.create({
      data: { name, email: `lti-h-${randomUUID()}@example.test`, emailVerified: true },
    });
    made.users.push(user.id);
    return user;
  }

  async function createClassroom(
    ownerId: string | null,
    options: { mode?: 'lms_only' | 'classmoji' | null; name?: string } = {}
  ) {
    const { db } = await m();
    const tag = randomBytes(4).toString('hex');
    const org = await db.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `lti-h-${tag}`, login: `lti-h-${tag}` },
    });
    made.orgs.push(org.id);
    const classroom = await db.classroom.create({
      data: {
        slug: `lti-h-${suffix}-${tag}`,
        name: options.name ?? `Class ${tag}`,
        git_org_id: org.id,
        content_namespace: 'x',
        content_repo: 'x',
        lti_learner_accounts: options.mode === undefined ? 'lms_only' : options.mode,
      },
    });
    made.classrooms.push(classroom.id);
    if (ownerId) {
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: ownerId,
          role: 'OWNER',
          has_accepted_invite: true,
        },
      });
    }
    return classroom;
  }

  async function createPlatform(
    options: {
      kind?: Kind;
      multiTenant?: boolean;
      apiOrigin?: string;
    } = {}
  ): Promise<FakePlatform> {
    const { db } = await m();
    const kind = options.kind ?? 'coursera';
    // A Coursera platform's addresses are on coursera.org.
    const top = kind === 'coursera' ? 'coursera.org' : 'example';
    const issuer = `https://fake-lms-${suffix}-${randomBytes(3).toString('hex')}.${top}`;
    const pair = await generateKeyPair('RS256');
    const kid = `kid-${randomBytes(3).toString('hex')}`;
    const jwk = await exportJWK(pair.publicKey);
    keysByUrl.set(`${issuer}/jwks`, { keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] });
    const row = await db.ltiPlatform.create({
      data: {
        name: `Fake ${kind}`,
        issuer,
        auth_url: `${issuer}/auth`,
        keys_url: `${issuer}/jwks`,
        api_origin: options.apiOrigin ?? issuer,
        token_url: `${issuer}/token`,
        kind,
        multi_tenant: options.multiTenant ?? false,
      },
    });
    made.platforms.push(row.id);
    return {
      id: row.id,
      issuer,
      kind,
      multiTenant: row.multi_tenant,
      privateKey: pair.privateKey,
      kid,
    };
  }

  async function createInstall(
    platform: FakePlatform,
    options: {
      registeredBy: string;
      clientId?: string;
      deploymentId?: string;
      proven?: boolean;
      approved?: boolean;
      tenant?: string | null;
      /**
       * A Canvas install's registered address. A pending Canvas install gets
       * the default launch's return URL host (`school.instructure.com`) unless
       * given (`null`: none); a proven one only when given.
       */
      canvasHost?: string | null;
    }
  ): Promise<FakeInstall> {
    const { db, lti } = await m();
    const clientId = options.clientId ?? `client-${randomBytes(3).toString('hex')}`;
    const deploymentId = options.deploymentId ?? `dep-${randomBytes(3).toString('hex')}`;
    const proven = options.proven ?? true;
    const platformRow = await db.ltiPlatform.findUniqueOrThrow({ where: { id: platform.id } });
    const canvasHost =
      platformRow.kind !== 'canvas'
        ? null
        : options.canvasHost !== undefined
          ? options.canvasHost
          : proven
            ? null
            : 'school.instructure.com';
    // A proven install holds the API origin its proof launch pinned.
    const apiOrigin = proven
      ? lti.provenApiOrigin(platformRow, { canvas_host: canvasHost }, options.tenant ?? null)
      : null;
    const row = await db.ltiInstall.create({
      data: {
        platform_id: platform.id,
        client_id: clientId,
        deployment_id: deploymentId,
        registered_by: options.registeredBy,
        proven_at: proven ? new Date() : null,
        approved_at: proven && (options.approved ?? true) ? new Date() : null,
        tenant: options.tenant ?? null,
        api_origin: apiOrigin,
        canvas_host: canvasHost,
      },
    });
    return { id: row.id, platform, clientId, deploymentId, tenant: row.tenant };
  }

  async function createLink(
    install: FakeInstall,
    classroomId: string,
    options: { courseKey: string; approved?: boolean; boundBy: string; mode?: string }
  ) {
    const { db } = await m();
    return db.ltiCourseLink.create({
      data: {
        install_id: install.id,
        platform_id: install.platform.id,
        tenant: install.tenant ?? '',
        course_key: options.courseKey,
        classroom_id: classroomId,
        bound_by: options.boundBy,
        approved_at: options.approved === false ? null : new Date(),
        learner_accounts: (options.mode ?? 'lms_only') as 'lms_only',
      },
    });
  }

  /** An LMS user key, as the launch computes it. */
  async function userKey(platform: FakePlatform, sub: string, tenant?: string | null) {
    const { lti } = await m();
    return lti.ltiUserKey({ id: platform.id, multi_tenant: platform.multiTenant }, sub, tenant);
  }

  /**
   * The `Origin` a platform's own page sends with its login initiation:
   * Coursera's site; for Canvas, the origin a proven install pinned (its API
   * origin, else its tenant's), or the address a pending one was registered
   * with. Throws for a Canvas install with neither: such a test names
   * `headers.origin` itself.
   */
  async function initiationOrigin(install: FakeInstall): Promise<string> {
    const { db } = await m();
    const row = await db.ltiInstall.findUniqueOrThrow({
      where: { id: install.id },
      include: { platform: true },
    });
    if (row.platform.kind === 'coursera') return 'https://www.coursera.org';
    const origin = row.proven_at
      ? (row.api_origin ?? (row.tenant ? `https://${row.tenant}` : null))
      : row.canvas_host && `https://${row.canvas_host}`;
    if (!origin) {
      throw new Error('This Canvas install has no initiation origin: pass headers.origin.');
    }
    return origin;
  }

  /**
   * The platform's login initiation; answers the auth redirect, its state and
   * nonce. An LMS sends a form POST from its own page (`initiationOrigin`, or
   * `headers.origin`).
   */
  async function login(
    jar: Jar,
    install: FakeInstall,
    extra: Record<string, string> = {},
    headers: Record<string, string> = {}
  ) {
    const { handlers } = await m();
    const url = new URL(`${WEBAPP}/lti/login`);
    const params = new URLSearchParams({
      iss: install.platform.issuer,
      login_hint: LOGIN_HINT,
      client_id: install.clientId,
      ...extra,
    });
    const origin = headers.origin ?? (await initiationOrigin(install));
    const request = new Request(url, {
      method: 'POST',
      headers: {
        cookie: jar.header(),
        'content-type': 'application/x-www-form-urlencoded',
        ...headers,
        origin,
      },
      body: params.toString(),
    });
    const response = jar.take(await handlers.handleLtiLogin(request));
    const location = response.headers.get('location') ?? '';
    if (response.status !== 302) return { response, location: null, state: '', nonce: '' };
    const target = new URL(location);
    return {
      response,
      location: target,
      state: target.searchParams.get('state')!,
      nonce: target.searchParams.get('nonce')!,
    };
  }

  /** The payload the fake platform signs for a launch. */
  function payload(install: FakeInstall, nonce: string, o: LaunchOptions = {}) {
    const family =
      o.productFamily === undefined ? DEFAULT_FAMILY[install.platform.kind] : o.productFamily;
    const custom =
      o.custom ?? (install.platform.kind === 'canvas' ? { masquerading_user: UNEXPANDED } : {});
    const claims: Record<string, unknown> = {
      nonce: o.nonce ?? nonce,
      name: o.name ?? 'Ada Learner',
      email: o.email ?? 'ada@lms.example',
      [`${LTI}message_type`]: o.messageType ?? 'LtiResourceLinkRequest',
      [`${LTI}version`]: o.version ?? '1.3.0',
      [`${LTI}deployment_id`]: o.deploymentId ?? install.deploymentId,
      [`${LTI}target_link_uri`]: o.targetLinkUri ?? `${WEBAPP}/lti/launch`,
      [`${LTI}context`]: { id: o.contextId ?? 'course-1', title: 'Fake course' },
      [`${LTI}resource_link`]: { id: 'rl-1' },
      [`${LTI}roles`]: o.roles ?? [ROLE('Learner')],
      [`${LTI}custom`]: custom,
      [`${LTI}tool_platform`]: {
        ...(family === null ? {} : { product_family_code: family }),
        ...(o.guid ? { guid: o.guid } : {}),
      },
      [`${LTI}launch_presentation`]: {
        return_url: o.returnUrl ?? 'https://school.instructure.com/courses/1/external_content',
      },
    };
    if (o.azp !== undefined) claims.azp = o.azp;
    const legacy =
      o.legacyUserId === undefined && install.platform.kind === 'canvas'
        ? LOGIN_HINT
        : o.legacyUserId;
    if (legacy) claims[`${LTI}lti11_legacy_user_id`] = legacy;
    if (o.lti1p1UserId !== undefined) claims[`${LTI}lti1p1`] = { user_id: o.lti1p1UserId };
    if (o.ags) claims['https://purl.imsglobal.org/spec/lti-ags/claim/endpoint'] = o.ags;
    if (o.nrps) {
      claims['https://purl.imsglobal.org/spec/lti-nrps/claim/namesroleservice'] = {
        context_memberships_url: o.nrps,
        service_versions: ['2.0'],
      };
    }
    for (const name of o.omit ?? []) delete claims[name];
    return claims;
  }

  /** The fake platform's id_token for a login. */
  function idToken(install: FakeInstall, nonce: string, o: LaunchOptions = {}) {
    const now = Math.floor(Date.now() / 1000);
    const jwt = new SignJWT(payload(install, nonce, o))
      .setProtectedHeader({ alg: 'RS256', kid: install.platform.kid })
      .setIssuer(install.platform.issuer)
      .setAudience(o.aud ?? install.clientId)
      .setIssuedAt(o.iat ?? now)
      .setExpirationTime(o.exp ?? now + 300);
    if (!(o.omit ?? []).includes('sub')) jwt.setSubject(o.sub ?? 'learner-1');
    return jwt.sign(o.key ?? install.platform.privateKey);
  }

  /** The verified claims a launch would carry (for the services, without HTTP). */
  async function claimsFor(install: FakeInstall, o: LaunchOptions = {}) {
    const { claims, db, lti } = await m();
    // Verified now: under the platform's stamp as it stands.
    const row = await db.ltiPlatform.findUniqueOrThrow({ where: { id: install.platform.id } });
    const read = claims.readLaunchClaims(
      { ...payload(install, 'n', o), sub: o.sub ?? 'learner-1' },
      {
        id: install.platform.id,
        kind: install.platform.kind,
        multi_tenant: install.platform.multiTenant,
      },
      {
        clientId: install.clientId,
        launchUrl: `${WEBAPP}/lti/launch`,
        platformStamp: lti.platformStamp(row),
        isLoginHint: value => value === LOGIN_HINT,
      }
    );
    if ('refused' in read) throw new Error(`claims refused: ${read.refused}`);
    return read;
  }

  async function post(
    jar: Jar,
    state: string,
    token: string,
    headers: Record<string, string> = {}
  ) {
    const { handlers } = await m();
    return jar.take(
      await handlers.handleLtiLaunch(
        new Request(`${WEBAPP}/lti/launch`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            'content-type': 'application/x-www-form-urlencoded',
            ...headers,
          },
          body: new URLSearchParams({ id_token: token, state }).toString(),
        })
      )
    );
  }

  async function follow(jar: Jar, path: string) {
    const { server } = await m();
    return jar.take(
      await server.auth.handler(
        new Request(`${WEBAPP}${path}`, { headers: { cookie: jar.header() } })
      )
    );
  }

  async function postJson(jar: Jar, path: string, body: unknown) {
    const { server } = await m();
    return jar.take(
      await server.auth.handler(
        new Request(`${WEBAPP}/api/auth${path}`, {
          method: 'POST',
          headers: { cookie: jar.header(), 'content-type': 'application/json', origin: WEBAPP },
          body: JSON.stringify(body),
        })
      )
    );
  }

  /** The LMS email of each jar's last `launch`. */
  const launchEmails = new WeakMap<Jar, { email: string }>();

  /**
   * `postJson` as a learner who types the LMS login's email whenever the link
   * screen asks for it: with the confirm, and before a sign-up there. For the
   * suites about everything else on that screen.
   */
  async function postJsonAnswering(jar: Jar, path: string, body: unknown) {
    const typed = launchEmails.get(jar);
    const sent = body as Record<string, unknown>;
    if (typed && path === '/lti/link/confirm') return postJson(jar, path, { typed, ...sent });
    if (typed && path === '/sign-up/email' && typeof sent.callbackURL === 'string') {
      const state = new URL(sent.callbackURL, WEBAPP).searchParams.get('state');
      if (state) await postJson(jar, '/lti/link/name', { state, email: sent.email, typed });
    }
    return postJson(jar, path, body);
  }

  /** A whole launch; answers the last response (the launch's, or continue's redirect). */
  async function launch(jar: Jar, install: FakeInstall, o: LaunchOptions = {}) {
    launchEmails.set(jar, { email: o.email ?? 'ada@lms.example' });
    const { state, nonce, location } = await login(jar, install);
    expect(location).not.toBeNull();
    const launched = await post(jar, state, await idToken(install, nonce, o));
    const next = launched.headers.get('location') ?? '';
    if (!next.startsWith('/api/auth/lti/continue')) return launched;
    return follow(jar, next);
  }

  /** Signs the jar in as `userId` with a full session (a row and a signed token cookie). */
  async function signIn(jar: Jar, userId: string) {
    const { db, server } = await m();
    const token = randomBytes(24).toString('base64url');
    await db.session.create({
      data: {
        id: randomUUID(),
        user_id: userId,
        token,
        expires_at: new Date(Date.now() + 3600_000),
      },
    });
    const { secret } = await server.auth.$context;
    const signature = createHmac('sha256', secret).update(token).digest('base64');
    jar.set('classmoji.session_token', encodeURIComponent(`${token}.${signature}`));
    return token;
  }

  /** Moves a launch session's token and expiry an hour back: past what a relaunch keeps as it is. */
  async function ageSession(where: { id: string } | { token: string }) {
    const { db } = await m();
    const { expires_at } = await db.session.findUniqueOrThrow({ where });
    await db.session.update({
      where,
      data: { expires_at: new Date(expires_at.getTime() - 60 * 60_000) },
    });
  }

  async function epoch(userId: string) {
    const { db } = await m();
    return (await db.user.findUniqueOrThrow({ where: { id: userId } })).session_epoch;
  }

  /** The user a launch-only key opened (its `lti` Account), or null. */
  async function userOfKey(key: string) {
    const { db } = await m();
    const account = await db.account.findFirst({ where: { provider_id: 'lti', account_id: key } });
    return account?.user_id ?? null;
  }

  async function cleanup() {
    const { db } = await m();
    const learnerIds = (
      await db.account.findMany({
        where: {
          provider_id: 'lti',
          OR: made.platforms.map(id => ({ account_id: { startsWith: `${id}|` } })),
        },
        select: { user_id: true },
      })
    ).map(a => a.user_id);
    const testStudents = (
      await db.ltiCourseLink.findMany({
        where: { platform_id: { in: made.platforms }, test_student_id: { not: null } },
        select: { test_student_id: true },
      })
    ).map(l => l.test_student_id!);
    await db.ltiCourseLink.deleteMany({ where: { platform_id: { in: made.platforms } } });
    await db.ltiInstall.deleteMany({ where: { platform_id: { in: made.platforms } } });
    await db.platformAuditLog.deleteMany({
      where: { target_type: 'lti_install', actor_id: { in: made.users } },
    });
    await db.ltiPlatform.deleteMany({ where: { id: { in: made.platforms } } });
    await db.classroom.deleteMany({ where: { id: { in: made.classrooms } } });
    await db.gitOrganization.deleteMany({ where: { id: { in: made.orgs } } });
    await db.user.deleteMany({
      where: { id: { in: [...made.users, ...learnerIds, ...testStudents] } },
    });
  }

  return {
    suffix,
    m,
    createUser,
    createClassroom,
    createPlatform,
    createInstall,
    createLink,
    userKey,
    login,
    initiationOrigin,
    payload,
    idToken,
    claimsFor,
    post,
    follow,
    postJson,
    postJsonAnswering,
    launch,
    signIn,
    ageSession,
    epoch,
    userOfKey,
    cleanup,
    track: (kind: keyof typeof made, id: string) => made[kind].push(id),
  };
}

/** Polls `check` until it holds (20 ms steps, 4 s at most). */
export async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('condition not met');
}

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
}
