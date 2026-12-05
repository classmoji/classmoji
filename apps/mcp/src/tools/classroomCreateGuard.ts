/**
 * The duplicate guard of `classroom_create`: a client that gives up on a slow
 * create and sends it again must not get a second classroom.
 *
 * The create keeps running after its client disconnects, and a second create
 * with the same name does not fail: the slug moves on to a suffixed one and the
 * content repository to a fresh name. So a committing create runs under a lock
 * per user (`withCreateLock`, in this process: the MCP server runs as one, as
 * its rate limits already assume), and inside it looks for a classroom this
 * user made a moment ago with the same name in the same organization or group
 * (`recentSameNameClassroom`). When there is one, the tool answers with it
 * (`already_created`) and makes nothing, unless the client asked to create
 * anyway (`allow_same_name`).
 *
 * Best effort: a web create and an MCP create at the same moment are not
 * serialized by this lock. Kept apart from the tool so it can be changed or
 * removed without touching the create.
 */

import getPrisma from '@classmoji/database';

/** How far back a same-name classroom counts as the one a retry already made. */
export const SAME_NAME_WINDOW_MS = 15 * 60 * 1000;

/** The tail of each user's queue of committing creates. */
const queues = new Map<string, Promise<void>>();

/**
 * How long a create waits for the same user's create before it: about the
 * longest a create takes. A waiter that gives up runs nothing.
 */
export const CREATE_LOCK_WAIT_MS = 60_000;

/** A create of this user's was still running after `CREATE_LOCK_WAIT_MS`. */
export class CreateLockBusyError extends Error {
  constructor() {
    super('A classroom create of yours is still running.');
    this.name = 'CreateLockBusyError';
  }
}

/**
 * Run `create` after every committing create of `userId` already queued here
 * has finished, so two of them never overlap. A caller that waits longer than
 * `waitMs` gives up with `CreateLockBusyError` and runs nothing; the creates
 * queued behind it still wait for the one running. The queue entry is dropped
 * once nothing waits behind it.
 */
export async function withCreateLock<T>(
  userId: string,
  create: () => Promise<T>,
  { waitMs = CREATE_LOCK_WAIT_MS }: { waitMs?: number } = {}
): Promise<T> {
  const previous = queues.get(userId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(resolve => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  queues.set(userId, tail);
  void tail.then(() => {
    if (queues.get(userId) === tail) queues.delete(userId);
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const turn = await Promise.race([
    previous.then(() => true),
    new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), waitMs);
    }),
  ]);
  clearTimeout(timer);
  if (!turn) {
    release();
    throw new CreateLockBusyError();
  }
  try {
    return await create();
  } finally {
    release();
  }
}

/** A classroom the guard answers with. */
export interface RecentClassroom {
  id: string;
  name: string;
  slug: string;
  status: string;
  created_at: Date;
}

/**
 * The newest classroom `userId` made in the organization or group row
 * `gitOrgId` within `SAME_NAME_WINDOW_MS`, whose name is `name` (both
 * trimmed: the Github create stores the name as sent), and where they are
 * still an accepted OWNER; null when there is none. One query on the
 * creator's classrooms.
 */
export async function recentSameNameClassroom({
  userId,
  gitOrgId,
  name,
  now = Date.now(),
}: {
  userId: string;
  gitOrgId: string;
  name: string;
  now?: number;
}): Promise<RecentClassroom | null> {
  const candidates = await getPrisma().classroom.findMany({
    where: {
      created_by: userId,
      git_org_id: gitOrgId,
      created_at: { gte: new Date(now - SAME_NAME_WINDOW_MS) },
      memberships: { some: { user_id: userId, role: 'OWNER', has_accepted_invite: true } },
    },
    select: { id: true, name: true, slug: true, status: true, created_at: true },
    orderBy: { created_at: 'desc' },
  });
  const wanted = name.trim();
  return candidates.find(classroom => classroom.name.trim() === wanted) ?? null;
}

/**
 * Whether `userId` made a classroom named `name` (trimmed) in the organization
 * or group row `gitOrgId` at or after `since`: whether a create that then
 * threw had already made its classroom. One query on the creator's
 * classrooms. `since` is read from this process's clock, the one a create
 * here stamps `created_at` with (the Prisma client fills that default, not
 * the database).
 */
export async function classroomMadeSince({
  userId,
  gitOrgId,
  name,
  since,
}: {
  userId: string;
  gitOrgId: string;
  name: string;
  since: Date;
}): Promise<boolean> {
  const made = await getPrisma().classroom.findMany({
    where: { created_by: userId, git_org_id: gitOrgId, created_at: { gte: since } },
    select: { name: true },
  });
  const wanted = name.trim();
  return made.some(classroom => classroom.name.trim() === wanted);
}

/** Test helper: forget every queue. */
export function resetCreateLocks(): void {
  queues.clear();
}
