/**
 * A confined launch session's turn token (an LMS learner's Ask Moji or quiz
 * agent turn) against a REAL Postgres: minted by the real
 * `mintMcpAccessToken`, resolved by the real `resolveInternalToken`, then
 * served through the real registry with every tool and resource registered.
 *
 *   - the token names its session and classroom, and serves its user as
 *     STUDENT in that classroom only: `whoami` lists that classroom alone, a
 *     classroom tool answers there and refuses the user's other classroom;
 *   - a surface that names no classroom (`feedback_read`) is not offered and
 *     is refused;
 *   - once the session ends the token is refused and no new one is minted;
 *     a session that no longer stands is ended as its token is refused;
 *   - a launch-only account gets no token outside its confined session.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import type { Viewer } from '../resolveViewer.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('a confined launch session’s token (database)', () => {
  const suite = randomUUID().slice(0, 8);
  const tokens: string[] = [];
  let prisma: Awaited<ReturnType<typeof loadPrisma>>;
  let orgId = '';
  let platformId = '';
  let classX = '';
  let classY = '';
  let linkId = '';
  let learnerId = '';
  let sessionId = '';

  async function loadPrisma() {
    return (await import('@classmoji/database')).default();
  }
  const auth = () => import('@classmoji/auth/mcp-token');
  const ref = (classroom: 'x' | 'y') => `conf-${suite}/conf-${suite}-${classroom}`;

  async function mint(options: { confinedSessionId?: string } = {}) {
    const { mintMcpAccessToken } = await auth();
    const { accessToken } = await mintMcpAccessToken(learnerId, options);
    tokens.push(accessToken);
    return accessToken;
  }

  async function connect(viewer: Viewer) {
    const { buildMcpServer } = await import('../../mcp/registry.ts');
    const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
    resetRateLimits();
    const server = buildMcpServer(viewer);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'confined-db-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
  }

  type CallResult = { isError?: boolean; content: Array<{ text: string }> };
  const text = (r: CallResult) => r.content.map(c => c.text).join('\n');

  beforeAll(async () => {
    prisma = await loadPrisma();
    const { registerAllTools } = await import('../../tools/index.ts');
    const { registerAllResources } = await import('../../resources/index.ts');
    const { registerToolDefinition } = await import('../../mcp/registry.ts');
    registerAllTools();
    registerAllResources();
    registerToolDefinition({
      name: 't_conf_db_classroom',
      title: 'Classroom read',
      description: 'any member',
      scope: 'read',
      roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
      inputSchema: { classroom: z.string() },
      handler: async (_args, ctx) => ({
        content: [
          {
            type: 'text',
            text: JSON.stringify({ id: ctx.classroom?.classroomId, role: ctx.classroom?.role }),
          },
        ],
      }),
    });

    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `conf-${suite}`, login: `conf-${suite}` },
    });
    orgId = org.id;
    const classroom = async (c: 'x' | 'y') =>
      (
        await prisma.classroom.create({
          data: {
            slug: `conf-${suite}-${c}`,
            git_org_id: orgId,
            name: `Confined ${suite} ${c}`,
            status: 'ACTIVE',
            content_namespace: `conf-${suite}-${c}`,
            content_repo: `content-conf-${suite}-${c}`,
          },
        })
      ).id;
    classX = await classroom('x');
    classY = await classroom('y');

    const platform = await prisma.ltiPlatform.create({
      data: {
        name: `Confined ${suite}`,
        issuer: `https://lti-${suite}.example.test`,
        auth_url: `https://lti-${suite}.example.test/auth`,
        keys_url: `https://lti-${suite}.example.test/keys`,
        api_origin: `https://lti-${suite}.example.test`,
        token_url: `https://lti-${suite}.example.test/token`,
        kind: 'coursera',
      },
    });
    platformId = platform.id;
    const install = await prisma.ltiInstall.create({
      data: {
        platform_id: platformId,
        client_id: `client-${suite}`,
        deployment_id: `deploy-${suite}`,
        approved_at: new Date(),
      },
    });
    linkId = (
      await prisma.ltiCourseLink.create({
        data: {
          install_id: install.id,
          platform_id: platformId,
          course_key: `course-${suite}`,
          classroom_id: classX,
          approved_at: new Date(),
          learner_accounts: 'lms_only',
        },
      })
    ).id;

    learnerId = (
      await prisma.user.create({
        data: {
          email: `conf-${suite}@example.test`,
          name: 'Confined learner',
          lti_created_at: new Date(),
        },
      })
    ).id;
    // A member of Y as well, which a confined token must never reach.
    for (const classroom_id of [classX, classY]) {
      await prisma.classroomMembership.create({
        data: { classroom_id, user_id: learnerId, role: 'STUDENT', has_accepted_invite: true },
      });
    }
    sessionId = (
      await prisma.session.create({
        data: {
          token: `conf-${suite}-${randomBytes(12).toString('hex')}`,
          user_id: learnerId,
          expires_at: new Date(Date.now() + 3_600_000),
          lti_classroom_id: classX,
          lti_course_link_id: linkId,
          lti_user_key: `user-${suite}`,
        },
      })
    ).id;
  });

  afterAll(async () => {
    if (learnerId) await prisma.user.delete({ where: { id: learnerId } }).catch(() => {});
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (platformId) {
      await prisma.ltiCourseLink.deleteMany({ where: { platform_id: platformId } }).catch(() => {});
      await prisma.ltiInstall.deleteMany({ where: { platform_id: platformId } }).catch(() => {});
      await prisma.ltiPlatform.delete({ where: { id: platformId } }).catch(() => {});
    }
  });

  it('is minted for the session and its classroom, and resolves confined to it', async () => {
    const { hashInternalToken } = await auth();
    const { resolveInternalToken } = await import('../internalToken.ts');
    const token = await mint({ confinedSessionId: sessionId });
    const row = await prisma.mcpInternalToken.findUniqueOrThrow({
      where: { token_hash: hashInternalToken(token) },
    });
    expect(row).toMatchObject({
      user_id: learnerId,
      client_id: 'classmoji-ask-moji',
      scopes: ['read'],
      confined_session_id: sessionId,
      confined_classroom_id: classX,
      impersonation_session_id: null,
    });
    const viewer = await resolveInternalToken(token);
    expect(viewer).toMatchObject({
      userId: learnerId,
      confined: { sessionId, classroomId: classX },
    });
  });

  it('serves its classroom only, as STUDENT, and lists only that classroom', async () => {
    const { resolveInternalToken } = await import('../internalToken.ts');
    const viewer = await resolveInternalToken(await mint({ confinedSessionId: sessionId }));
    // The same Ask Moji viewer without the binding is offered feedback_read,
    // so what withholds it below is the confinement, not the client.
    const unbound = await connect({ ...viewer, confined: null });
    try {
      expect((await unbound.listTools()).tools.map(t => t.name)).toContain('feedback_read');
    } finally {
      await unbound.close();
    }
    // A git identity on the row (written straight to the table) is never
    // handed out through the confined token.
    const git = await prisma.account.create({
      data: {
        user_id: learnerId,
        provider_id: 'github',
        account_id: `gh-${suite}`,
        username: `conf-gh-${suite}`,
      },
    });
    const open = await connect({ ...viewer, confined: null });
    try {
      const who = (await open.callTool({ name: 'whoami', arguments: {} })) as CallResult;
      expect((JSON.parse(text(who)) as { login: string | null }).login).toBe(`conf-gh-${suite}`);
    } finally {
      await open.close();
    }
    const client = await connect(viewer);
    try {
      const who = (await client.callTool({ name: 'whoami', arguments: {} })) as CallResult;
      await prisma.account.delete({ where: { id: git.id } });
      expect(who.isError).toBeFalsy();
      const identity = JSON.parse(text(who)) as {
        login: string | null;
        memberships: Array<{ classroom: string; roles: string[] }>;
      };
      // No git identity for a confined session's token.
      expect(identity.login).toBeNull();
      const memberships = identity.memberships;
      expect(memberships.map(m => [m.classroom, m.roles])).toEqual([[ref('x'), ['STUDENT']]]);

      const own = (await client.callTool({
        name: 't_conf_db_classroom',
        arguments: { classroom: ref('x') },
      })) as CallResult;
      expect(own.isError).toBeFalsy();
      expect(JSON.parse(text(own))).toEqual({ id: classX, role: 'STUDENT' });

      const other = (await client.callTool({
        name: 't_conf_db_classroom',
        arguments: { classroom: ref('y') },
      })) as CallResult;
      expect(other.isError).toBe(true);

      const { tools } = await client.listTools();
      const names = tools.map(t => t.name);
      expect(names).toContain('whoami');
      expect(names).not.toContain('feedback_read');
      // Not registered on this token's server at all, so a call finds no tool.
      await expect(client.callTool({ name: 'feedback_read', arguments: {} })).rejects.toThrow(
        /not found/
      );
    } finally {
      await client.close();
    }
  });

  it('reads its own file upload work in its class, and is offered no tool that changes it', async () => {
    const { resolveInternalToken } = await import('../internalToken.ts');
    const handInIn = async (classroom_id: string) => {
      const { id: module_id } = await prisma.module.create({
        data: { classroom_id, title: 'Week 1' },
      });
      const { id } = await prisma.assignment.create({
        data: { module_id, type: 'SUBMISSION', title: 'Essay', is_published: true },
      });
      return id;
    };
    const essay = await handInIn(classX);
    const elsewhere = await handInIn(classY);
    const client = await connect(
      await resolveInternalToken(await mint({ confinedSessionId: sessionId }))
    );
    try {
      const call = async (name: string, args: Record<string, unknown>) =>
        (await client.callTool({ name, arguments: args })) as CallResult;
      const own = await call('my_handin', { classroom: ref('x'), assignment_id: essay });
      expect(own.isError).toBeFalsy();
      expect(JSON.parse(text(own))).toMatchObject({ assignment: { id: essay }, submission: null });
      const thread = await call('handin_comments_list', {
        classroom: ref('x'),
        assignment_id: essay,
      });
      expect(thread.isError).toBeFalsy();

      // Another class of theirs, by its name or by the assignment's id.
      for (const classroom of [ref('x'), ref('y')]) {
        for (const name of ['my_handin', 'handin_comments_list']) {
          expect((await call(name, { classroom, assignment_id: elsewhere })).isError).toBe(true);
        }
      }

      // The token reads only: submitting and commenting stay on the page.
      const names = (await client.listTools()).tools.map(t => t.name);
      expect(names).toEqual(expect.arrayContaining(['my_handin', 'handin_comments_list']));
      for (const name of [
        'handin_upload_start',
        'handin_submit',
        'handin_comment_add',
        'handin_comment_delete',
      ]) {
        expect(names).not.toContain(name);
        await expect(client.callTool({ name, arguments: {} })).rejects.toThrow(/not found/);
      }
    } finally {
      await client.close();
    }
  });

  it('is refused once the session ends, and no new one is minted for it', async () => {
    const { resolveInternalToken } = await import('../internalToken.ts');
    const token = await mint({ confinedSessionId: sessionId });
    await expect(resolveInternalToken(token)).resolves.toBeTruthy();
    await prisma.session.delete({ where: { id: sessionId } });
    await expect(resolveInternalToken(token)).rejects.toThrow(/has ended/);
    await expect(mint({ confinedSessionId: sessionId })).rejects.toThrow(/confined session/);
  });

  it('ends a confined session that no longer stands as it refuses the token', async () => {
    const { resolveInternalToken } = await import('../internalToken.ts');
    const dead = await prisma.session.create({
      data: {
        token: `conf-${suite}-${randomBytes(12).toString('hex')}`,
        user_id: learnerId,
        expires_at: new Date(Date.now() + 3_600_000),
        lti_classroom_id: classX,
        lti_course_link_id: linkId,
        lti_user_key: `user-${suite}`,
      },
    });
    const token = await mint({ confinedSessionId: dead.id });
    await expect(resolveInternalToken(token)).resolves.toBeTruthy();
    await prisma.session.update({
      where: { id: dead.id },
      data: { expires_at: new Date(Date.now() - 1_000) },
    });
    await expect(resolveInternalToken(token)).rejects.toThrow(/has ended/);
    expect(await prisma.session.findUnique({ where: { id: dead.id } })).toBeNull();
  });

  it('a launch-only account gets no token outside a confined session', async () => {
    await expect(mint()).rejects.toThrow(/launch-only/);
  });
});
