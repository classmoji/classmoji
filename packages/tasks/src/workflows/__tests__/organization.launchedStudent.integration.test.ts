/**
 * What removing a student an LMS launch enrolled does on Github, on a REAL
 * Postgres: the launch (`openLaunch`), Github's `member_added` and the removal
 * task are the real ones, against a fake Github that keeps the organization's
 * members and invitations.
 *
 * Someone Classmoji brought into the organization leaves it with their last
 * class there; someone only a launch enrolled stays, since Classmoji did
 * nothing to put them there.
 *
 * SAFETY: fixtures are namespaced and torn down in afterAll. Skipped unless
 * DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  metadata: { get: () => undefined, set: () => {} },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../gitRepo.ts', () => ({
  createRepositoriesTask: { trigger: vi.fn() },
  addCollaboratorsToRepoTask: { trigger: vi.fn() },
}));

/** The fake Github: each login's standing in the one organization. */
const standing = vi.hoisted(() => new Map<string, 'active' | 'pending'>());
vi.mock('@classmoji/services', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services')>()),
  getGitProvider: () => ({
    getLoginById: async (id: string) => id.replace('id-', ''),
    // As Github does: someone who is not a member is invited.
    addTeamMember: async (_org: string, _team: string, login: string) => {
      if (!standing.has(login)) standing.set(login, 'pending');
    },
    removeTeamMember: async () => {},
    orgMembership: async (_org: string, login: string) => {
      const state = standing.get(login);
      return state ? { state, role: 'member' } : null;
    },
    removeFromOrganization: async (_org: string, login: string) => void standing.delete(login),
    withdrawOrganizationInvitation: async (_org: string, login: string) =>
      void standing.delete(login),
  }),
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const { default: getPrisma } = await import('@classmoji/database');
const { ClassmojiService, getGitProvider } = await import('@classmoji/services');
const { openLaunch } = await import('@classmoji/services/lti-launch');
const { ltiUserKey, platformStamp } = await import('@classmoji/services/lti');
const { memberAddedHandlerTask, removeUserFromOrganizationTask } =
  await import('../organization.ts');

describe.skipIf(!RUN)('a launched student leaves the class (real database)', () => {
  const db = getPrisma();
  const suite = randomBytes(4).toString('hex');
  const userIds: string[] = [];
  let org: { id: string; login: string; provider_id: string };
  let platform: Awaited<ReturnType<typeof db.ltiPlatform.create>>;
  let install: { id: string };
  let registrar: { id: string };
  let seq = 0;
  const next = () => `${suite}-${++seq}`;

  beforeAll(async () => {
    registrar = await db.user.create({ data: { name: 'Registrar' } });
    userIds.push(registrar.id);
    org = await db.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `launched-${suite}`,
        login: `launched-${suite}`,
        github_installation_id: '7',
      },
    });
    const issuer = `https://lms-${suite}.example`;
    platform = await db.ltiPlatform.create({
      data: {
        name: 'Fake LMS',
        issuer,
        auth_url: `${issuer}/auth`,
        keys_url: `${issuer}/jwks`,
        api_origin: issuer,
        token_url: `${issuer}/token`,
        kind: 'canvas',
      },
    });
    install = await db.ltiInstall.create({
      data: {
        platform_id: platform.id,
        client_id: `client-${suite}`,
        deployment_id: `dep-${suite}`,
        registered_by: registrar.id,
        proven_at: new Date(),
        approved_at: new Date(),
      },
    });
  });

  afterAll(async () => {
    await db.ltiCourseLink.deleteMany({ where: { platform_id: platform.id } });
    await db.ltiInstall.deleteMany({ where: { platform_id: platform.id } });
    await db.ltiPlatform.delete({ where: { id: platform.id } });
    await db.classroom.deleteMany({ where: { git_org_id: org.id } });
    await db.gitOrganization.delete({ where: { id: org.id } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
  });

  /** A class of the organization, linked to a course of the LMS. */
  const makeClass = async ({ studentsUseGit = true } = {}) => {
    const slug = `launched-${next()}`;
    const classroom = await db.classroom.create({
      data: {
        slug,
        name: slug,
        git_org_id: org.id,
        content_namespace: slug,
        content_repo: slug,
        students_use_git: studentsUseGit,
        lti_learner_accounts: 'classmoji',
      },
    });
    const link = await db.ltiCourseLink.create({
      data: {
        install_id: install.id,
        platform_id: platform.id,
        tenant: '',
        course_key: slug,
        classroom_id: classroom.id,
        bound_by: registrar.id,
        approved_at: new Date(),
        learner_accounts: 'classmoji',
      },
    });
    return { ...classroom, linkId: link.id };
  };
  type Class = Awaited<ReturnType<typeof makeClass>>;

  /** Someone with a Github account whose LMS login is linked. */
  const person = async () => {
    const login = `learner-${next()}`;
    const user = await db.user.create({
      data: { name: login, email: `${login}@example.test`, emailVerified: true },
    });
    userIds.push(user.id);
    await db.account.createMany({
      data: [
        { user_id: user.id, provider_id: 'github', account_id: `id-${login}`, username: login },
        {
          user_id: user.id,
          provider_id: 'lti-linked',
          account_id: ltiUserKey({ id: platform.id, multi_tenant: false }, login, null),
        },
      ],
    });
    return { id: user.id, login };
  };
  type Person = Awaited<ReturnType<typeof person>>;

  const rosterAdd = (c: Class, p: Person) =>
    db.classroomMembership.create({
      data: { classroom_id: c.id, user_id: p.id, role: 'STUDENT' },
    });

  const launch = async (c: Class, p: Person) => {
    const opened = await openLaunch(
      {
        platformId: platform.id,
        platformStamp: platformStamp(platform),
        verifiedAt: Date.now(),
        clientId: `client-${suite}`,
        deploymentId: `dep-${suite}`,
        sub: p.login,
        tenant: null,
        returnHost: null,
        name: p.login,
        shownName: p.login,
        email: null,
        loginMatches: true,
        roles: {
          context: ['Learner'],
          teachingAssistant: false,
          instructorSubRole: false,
          testUser: false,
        },
        contextId: c.slug,
        courseKey: c.slug,
        contextTitle: null,
        resourceLinkId: null,
        custom: { page: null, deck: null, assignment: null, pageId: null, quizId: null },
        actingId: null,
        agsLineitems: null,
        agsLineitem: null,
        nrpsMemberships: null,
      },
      {
        linkId: c.linkId,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
        joined: true,
      }
    );
    expect(opened).not.toHaveProperty('refused');
    expect(
      await db.classroomMembership.count({
        where: { classroom_id: c.id, user_id: p.id, role: 'STUDENT', has_accepted_invite: true },
      })
    ).toBe(1);
  };

  /** They accept the organization's invitation: Github tells us. */
  const acceptOnGithub = async (p: Person) => {
    standing.set(p.login, 'active');
    const run = (memberAddedHandlerTask as unknown as { run: (p: unknown) => Promise<void> }).run;
    await run({
      membership: { user: { login: p.login } },
      organization: { id: org.provider_id, login: org.login },
    });
  };

  const removeFrom = async (c: Class, p: Person) => {
    const membership = await db.classroomMembership.findFirstOrThrow({
      where: { classroom_id: c.id, user_id: p.id, role: 'STUDENT' },
    });
    const run = (
      removeUserFromOrganizationTask as unknown as { run: (p: unknown) => Promise<unknown> }
    ).run;
    await run({
      payload: {
        user: {
          id: p.id,
          login: p.login,
          has_accepted_invite: membership.has_accepted_invite,
        },
        gitOrganization: await db.gitOrganization.findUniqueOrThrow({ where: { id: org.id } }),
        classroom: { id: c.id, slug: c.slug },
        role: 'STUDENT',
      },
    });
    expect(
      await db.classroomMembership.count({ where: { classroom_id: c.id, user_id: p.id } })
    ).toBe(0);
  };

  it('on the roster, in the organization through a class since left, then launched: they leave it', async () => {
    const [a, b] = [await makeClass(), await makeClass()];
    const p = await person();
    await rosterAdd(b, p);
    await acceptOnGithub(p);
    await rosterAdd(a, p);
    await removeFrom(b, p);
    expect(standing.get(p.login)).toBe('active');

    await launch(a, p);
    await removeFrom(a, p);
    expect(standing.has(p.login)).toBe(false);
  });

  it('launched into one class while in another they joined, then both left: they leave it', async () => {
    const [a, b] = [await makeClass(), await makeClass()];
    const p = await person();
    await rosterAdd(b, p);
    await acceptOnGithub(p);
    await launch(a, p);
    await removeFrom(b, p);
    expect(standing.get(p.login)).toBe('active');
    await removeFrom(a, p);
    expect(standing.has(p.login)).toBe(false);
  });

  it('only launched, in the organization for reasons of their own: they stay', async () => {
    const [a, noGit] = [await makeClass(), await makeClass({ studentsUseGit: false })];
    const p = await person();
    standing.set(p.login, 'active');
    await rosterAdd(noGit, p);
    await launch(a, p);
    await removeFrom(noGit, p);
    await removeFrom(a, p);
    expect(standing.get(p.login)).toBe('active');
  });

  it('launched, then put on a team, which invites them: they leave it', async () => {
    const a = await makeClass();
    const p = await person();
    await launch(a, p);
    // What adding them to a team of the class does on Github, with no git step.
    await getGitProvider({ provider: 'GITHUB' } as never).addTeamMember(org.login, 'reds', p.login);
    expect(standing.get(p.login)).toBe('pending');
    await acceptOnGithub(p);
    expect(await ClassmojiService.classroomMembership.enrolledByLaunchAlone(a.id, p.id)).toBe(
      false
    );
    await removeFrom(a, p);
    expect(standing.has(p.login)).toBe(false);
  });

  it('removed and launched back: only a launch’s again', async () => {
    const a = await makeClass();
    const p = await person();
    await rosterAdd(a, p);
    await acceptOnGithub(p);
    await removeFrom(a, p);
    expect(standing.has(p.login)).toBe(false);
    // Later in the organization on their own.
    await db.ltiLaunchBlock.deleteMany({ where: { classroom_id: a.id, user_id: p.id } });
    standing.set(p.login, 'active');
    await launch(a, p);
    await removeFrom(a, p);
    expect(standing.get(p.login)).toBe('active');
  });
});
