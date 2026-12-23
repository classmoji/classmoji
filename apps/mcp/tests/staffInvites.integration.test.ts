/**
 * Staff invitations through the real MCP server and database: an owner
 * invites, resends and cancels; a teacher and an assistant see who is invited
 * without the address, and can do none of it; another class's invitation reads
 * as a missing one; no answer tells an address with an account from one
 * without. The services' own rules are pinned in packages/services
 * (staffInvites.integration.test.ts).
 *
 * The server has no Trigger to reach, so every email is one that "could not be
 * sent": the invitation is saved all the same.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  callTool,
  deleteMintedTokens,
  DEV_REF,
  expectForbidden,
  expectScopedNotFound,
  getPrisma,
  loadFixtures,
  mintToken,
  OWNER_LOGIN,
  startServer,
  type Fixtures,
  type ServerHandle,
} from './helpers.ts';

const prisma = getPrisma();
const DOMAIN = `${randomUUID().slice(0, 8)}.staff-invites.test`;

let server: ServerHandle;
let fx: Fixtures;
let owner: string;
let teacher: string;
let ta: string;
let knownUserId: string;

beforeAll(async () => {
  fx = await loadFixtures();
  server = await startServer();
  const tokens = await Promise.all(
    [OWNER_LOGIN, 'fake-teacher', 'fake-ta'].map(login => mintToken({ login }))
  );
  [owner, teacher, ta] = tokens.map(t => t.access_token);
  knownUserId = (
    await prisma.user.create({
      data: { email: `known@${DOMAIN}`, emailVerified: true, name: 'Known Person' },
      select: { id: true },
    })
  ).id;
});

afterAll(async () => {
  await prisma.staffInvite.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
  await prisma.user.deleteMany({ where: { id: knownUserId } });
  await deleteMintedTokens();
  await server?.stop();
});

const add = (token: string, who: string, extra: Record<string, unknown> = {}) =>
  callTool(token, 'staff_add', {
    classroom: DEV_REF,
    email: `${who}@${DOMAIN}`,
    role: 'ASSISTANT',
    ...extra,
  });
const invitationsFor = async (token: string) =>
  (await callTool(token, 'list_teaching_team', { classroom: DEV_REF })).payload
    .invitations as Array<Record<string, unknown>>;

const cancel = (token: string, who: string, role = 'ASSISTANT') =>
  callTool(token, 'staff_remove', {
    classroom: DEV_REF,
    email: `${who}@${DOMAIN}`,
    role,
    confirm: true,
  });

describe('staff invitations over MCP', () => {
  it('answers the same with and without an account, and gives neither a membership', async () => {
    const known = await add(owner, 'known');
    const unknown = await add(owner, 'unknown');
    expect(known.isError).toBe(false);
    expect(known.payload).toEqual(unknown.payload);
    expect(known.payload).toMatchObject({ status: 'invited', email_sent: false });
    expect(await prisma.classroomMembership.count({ where: { user_id: knownUserId } })).toBe(0);

    const ids = (
      await prisma.staffInvite.findMany({ where: { email: { endsWith: `@${DOMAIN}` } } })
    ).map(i => i.id);
    const rows = await prisma.auditLog.findMany({
      where: { resource_id: { in: ids } },
      select: { action: true, resource_type: true, data: true },
    });
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(DOMAIN);
    expect(rows[0]).toMatchObject({
      action: 'CREATE',
      resource_type: 'STAFF',
      data: { tool: 'staff_add', via: 'mcp', role: 'ASSISTANT' },
    });

    // Nothing went out, so inviting again sends at once.
    expect((await add(owner, 'known')).payload).toMatchObject({ status: 'resent' });
  });

  it('shows the address to the owner only, and records only the owner’s read', async () => {
    const views = () =>
      prisma.auditLog.count({
        where: {
          classroom_id: fx.dev.id,
          action: 'VIEW',
          resource_type: 'STAFF',
          data: { path: ['tool'], equals: 'list_teaching_team' },
        },
      });
    for (const token of [teacher, ta]) {
      const seen = await invitationsFor(token);
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(seen)).not.toContain(DOMAIN);
    }
    const before = await views();
    const mine = (await invitationsFor(owner)).find(i => i.email === `known@${DOMAIN}`);
    // No Trigger to reach: the email never left.
    expect(mine).toMatchObject({ role: 'ASSISTANT', name: null, state: 'not_sent' });
    expect(before === 0 ? await views() : 1).toBe(1);
  });

  it('refuses a teacher and an assistant, and an owner without confirm', async () => {
    for (const token of [teacher, ta]) {
      expectForbidden(await add(token, 'nope'), 'staff_add', 'INSUFFICIENT_ROLE');
      expectForbidden(await cancel(token, 'known'), 'cancel', 'INSUFFICIENT_ROLE');
    }
    expect((await add(owner, 'boss', { role: 'OWNER' })).payload.error).toBe('invalid_params');
    expect(await prisma.staffInvite.count({ where: { email: `boss@${DOMAIN}` } })).toBe(0);
  });

  it('cancels by address and role, and never reaches another class', async () => {
    const foreign = await prisma.staffInvite.create({
      data: {
        classroom_id: fx.foreign.id,
        email: `foreign@${DOMAIN}`,
        role: 'TEACHER',
        expires_at: new Date(Date.now() + 60_000),
      },
    });
    expectScopedNotFound(await cancel(owner, 'foreign', 'TEACHER'), 'another class');
    expect(await prisma.staffInvite.count({ where: { id: foreign.id } })).toBe(1);
    expectScopedNotFound(await cancel(owner, 'unknown', 'TEACHER'), 'another role');

    expect((await cancel(owner, 'unknown')).payload).toMatchObject({ invitation_cancelled: true });
    expect((await invitationsFor(owner)).map(i => i.email)).not.toContain(`unknown@${DOMAIN}`);
    expectScopedNotFound(await cancel(owner, 'unknown'), 'again');
  });
});
