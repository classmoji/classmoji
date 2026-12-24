/**
 * A confined launch session (an LMS learner's) in live editing: it joins only
 * rooms of its own classroom, and there only as the STUDENT it is, under the
 * rule any student gets (page and deck rooms admit editors only). A room of
 * another classroom is refused as if it had no session, with nothing
 * recorded; the 60-s re-check holds it to the same rule.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Role } from '@classmoji/database/client';
import { roomName } from '@classmoji/collab';
import { SCHEMA_VERSION } from '@classmoji/page-schema';

import { createAdapterRegistry } from '../src/adapters/registry.ts';
import { AccessRechecker, authenticate, type CollabSession } from '../src/auth.ts';
import type { AuditEntry, AuditSink, NonMemberRefusal } from '../src/audit.ts';
import { confinedRole, resolveConfinement } from '../src/confined.ts';
import { CLASSROOM_ID, createWorld, makePage, pageAdapterFor, ORIGIN } from './helpers.ts';

const CLASS_X = CLASSROOM_ID;
const CLASS_Y = 'class-y';

describe('confinedRole', () => {
  it('leaves a full session alone', () => {
    expect(confinedRole(null, CLASS_X, 'OWNER')).toBe('OWNER');
    expect(confinedRole(undefined, CLASS_X, null)).toBeNull();
  });

  it('is STUDENT, and only STUDENT, in its own classroom', () => {
    const confined = { classroomId: CLASS_X };
    expect(confinedRole(confined, CLASS_X, 'STUDENT')).toBe('STUDENT');
    expect(confinedRole(confined, CLASS_X, 'OWNER')).toBeNull();
    expect(confinedRole(confined, CLASS_X, 'TEACHER')).toBeNull();
    expect(confinedRole(confined, CLASS_X, 'ASSISTANT')).toBeNull();
    expect(confinedRole(confined, CLASS_X, null)).toBeNull();
  });

  it('holds no role in another classroom', () => {
    expect(confinedRole({ classroomId: CLASS_X }, CLASS_Y, 'STUDENT')).toBeNull();
    expect(confinedRole({ classroomId: CLASS_X }, CLASS_Y, 'OWNER')).toBeNull();
  });
});

describe('resolveConfinement', () => {
  const deps = (live: { userId: string; classroomId: string } | null, linkSession = false) => {
    const ended: string[] = [];
    return {
      ended,
      deps: {
        isLinkSession: async () => linkSession,
        markerOf: (session: unknown) => {
          const row = (session as { session?: { id?: string; lti_classroom_id?: string | null } })
            .session;
          return row?.lti_classroom_id && row.id
            ? { sessionId: row.id, classroomId: row.lti_classroom_id }
            : null;
        },
        live: async () => live,
        end: async (sessionId: string) => void ended.push(sessionId),
      },
    };
  };

  it('is null for a full session, with no live read', async () => {
    const t = deps(null);
    const live = vi.spyOn(t.deps, 'live');
    expect(await resolveConfinement({ session: { id: 's1' } }, 'u1', t.deps)).toBeNull();
    expect(live).not.toHaveBeenCalled();
  });

  it('is the live classroom for a confined session that stands', async () => {
    const t = deps({ userId: 'u1', classroomId: CLASS_X });
    expect(
      await resolveConfinement({ session: { id: 's1', lti_classroom_id: CLASS_X } }, 'u1', t.deps)
    ).toEqual({ classroomId: CLASS_X });
    expect(t.ended).toEqual([]);
  });

  it('ends a confined session that no longer stands, or names another user', async () => {
    const gone = deps(null);
    expect(
      await resolveConfinement(
        { session: { id: 's1', lti_classroom_id: CLASS_X } },
        'u1',
        gone.deps
      )
    ).toBe('ended');
    expect(gone.ended).toEqual(['s1']);

    const other = deps({ userId: 'u2', classroomId: CLASS_X });
    expect(
      await resolveConfinement(
        { session: { id: 's2', lti_classroom_id: CLASS_X } },
        'u1',
        other.deps
      )
    ).toBe('ended');
    expect(other.ended).toEqual(['s2']);
  });

  it('signs out a link session without ending it (only the link flow does)', async () => {
    const link = deps(null, true);
    expect(
      await resolveConfinement(
        { session: { id: 's3', lti_classroom_id: CLASS_X } },
        'u1',
        link.deps
      )
    ).toBe('ended');
    expect(link.ended).toEqual([]);
  });
});

// ─── authenticate and the re-check ─────────────────────────────────────────

function setup(sessions: Record<string, CollabSession>, roles: Record<string, Role>) {
  const world = createWorld();
  world.pages.set('page-x', makePage('page-x'));
  world.pages.set('page-y', { ...makePage('page-y', { id: CLASS_Y }), classroom_id: CLASS_Y });
  for (const [key, role] of Object.entries(roles)) world.roles.set(key, role);
  const entries: AuditEntry[] = [];
  const nonMembers: NonMemberRefusal[] = [];
  const audit: AuditSink = {
    record: async entry => void entries.push(entry),
    recordNonMemberRefusal: async refusal => void nonMembers.push(refusal),
  };
  const deps = {
    config: { allowedOrigins: new Set([ORIGIN]) },
    sessions: { resolve: async (cookie: string) => sessions[cookie] ?? null },
    store: { get: async () => null },
    adapters: createAdapterRegistry({ page: pageAdapterFor(world) }),
    audit,
  };
  const join = (cookie: string, pageId: string) =>
    authenticate(
      {
        documentName: roomName('page', pageId, 1),
        token: JSON.stringify({ schemaVersion: SCHEMA_VERSION }),
        requestHeaders: new Headers({ origin: ORIGIN, cookie }) as never,
        connectionConfig: { readOnly: true, isAuthenticated: false } as never,
      },
      deps
    );
  // Audit writes are fired and not awaited: let them land.
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));
  return { deps, join, entries, nonMembers, settle };
}

const confinedTo = (classroomId: string): CollabSession => ({
  userId: 'learner',
  name: 'Learner',
  sessionToken: 'tok',
  confined: { classroomId },
});

describe('authenticate: a confined session', () => {
  it('is refused in a room of another classroom, as signed out, with nothing recorded', async () => {
    // The same person holds an editor role in Y; confined to X, they hold nothing there.
    const t = setup(
      { confined: confinedTo(CLASS_X) },
      { [`learner:${CLASS_Y}`]: 'OWNER', [`learner:${CLASS_X}`]: 'STUDENT' }
    );
    await expect(t.join('confined', 'page-y')).rejects.toMatchObject({
      reason: 'forbidden',
      detail: 'no session for this classroom',
    });
    await t.settle();
    expect(t.entries).toEqual([]);
    expect(t.nonMembers).toEqual([]);
  });

  it('is a STUDENT in its own classroom: refused like any student, with a member row', async () => {
    const t = setup({ confined: confinedTo(CLASS_X) }, { [`learner:${CLASS_X}`]: 'STUDENT' });
    await expect(t.join('confined', 'page-x')).rejects.toMatchObject({ reason: 'forbidden' });
    await t.settle();
    expect(t.entries).toEqual([
      expect.objectContaining({
        userId: 'learner',
        classroomId: CLASS_X,
        role: 'STUDENT',
        action: 'ACCESS_DENIED',
      }),
    ]);
  });

  it('never edits on an editor row in its own classroom', async () => {
    const t = setup(
      { confined: confinedTo(CLASS_X), full: { ...confinedTo(CLASS_X), confined: null } },
      { [`learner:${CLASS_X}`]: 'OWNER' }
    );
    await expect(t.join('confined', 'page-x')).rejects.toMatchObject({ reason: 'forbidden' });
    // The same user on a full session is an owner, and joins.
    await expect(t.join('full', 'page-x')).resolves.toMatchObject({
      classroomId: CLASS_X,
      role: 'OWNER',
    });
  });
});

describe('the re-check holds a confined session to the same rule', () => {
  it('closes a connection whose session is now confined to the room’s classroom', async () => {
    const sessions: Record<string, CollabSession> = {
      cookie: { ...confinedTo(CLASS_X), confined: null },
    };
    const t = setup(sessions, { [`learner:${CLASS_X}`]: 'OWNER' });
    const ctx = await t.join('cookie', 'page-x');

    const closed: number[] = [];
    const connection = {
      context: ctx,
      webSocket: { readyState: 1, close: (code: number) => void closed.push(code) },
      onClose: () => {},
    };
    const rechecker = new AccessRechecker(t.deps, 60_000);
    rechecker.track(connection as never, 'cookie');

    await rechecker.sweep();
    expect(closed).toEqual([]);

    // The cookie now names a confined session: its owner row no longer counts.
    sessions.cookie = confinedTo(CLASS_X);
    await rechecker.sweep();
    expect(closed).toHaveLength(1);
  });

  it('closes one confined to another classroom', async () => {
    const sessions: Record<string, CollabSession> = {
      cookie: { ...confinedTo(CLASS_X), confined: null },
    };
    const t = setup(sessions, { [`learner:${CLASS_X}`]: 'OWNER' });
    const ctx = await t.join('cookie', 'page-x');
    const closed: number[] = [];
    const rechecker = new AccessRechecker(t.deps, 60_000);
    rechecker.track(
      {
        context: ctx,
        webSocket: { readyState: 1, close: (code: number) => void closed.push(code) },
        onClose: () => {},
      } as never,
      'cookie'
    );
    sessions.cookie = confinedTo(CLASS_Y);
    await rechecker.sweep();
    expect(closed).toHaveLength(1);
  });
});
