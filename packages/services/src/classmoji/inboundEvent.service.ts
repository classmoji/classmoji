import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';

/**
 * Deliveries the web app accepts before Trigger.dev runs anything: a Gitlab
 * webhook (`/api/webhooks/gitlab/<id>`) or a student repo's autograding report
 * (`/api/autograde`). The row is written before the sender is answered, so the
 * answer means "stored", not "a run started": when starting the run fails, the
 * `inbound-events-dispatch` task starts it later from the row.
 */

export type InboundSource = 'gitlab' | 'autograde';

export interface AcceptInput {
  source: InboundSource;
  /** What sent it: the Gitlab instance id, or the git repo id. */
  scopeId: string;
  /** The sender's own id for the delivery: a second one with it is a repeat. */
  dedupKey: string;
  event?: string | null;
  payload: Prisma.InputJsonValue;
}

export interface Budget {
  /** At most this many deliveries of the sender stored since `since`. */
  max: number;
  since: Date;
  /**
   * Hold the sender to `max` exactly: the count and the insert happen under a
   * lock per sender, and a post that arrives while another of the same sender
   * is being stored is `limited` instead of waiting (so a burst cannot tie up
   * the connection pool). Without it the count is read first and a burst can
   * pass `max` by a few.
   */
  strict?: boolean;
}

export type Accepted = { id: string; duplicate: boolean; limited?: false } | { limited: true };

/**
 * Store a delivery. `duplicate` when this sender already delivered it, and
 * `limited` when the sender's budget is spent (nothing is stored). The budget
 * is counted in the database, so it is the same on every web app machine.
 */
export async function accept(input: AcceptInput, budget: Budget): Promise<Accepted> {
  const where = { source: input.source, scope_id: input.scopeId };
  const key = { source_scope_id_dedup_key: { ...where, dedup_key: input.dedupKey } };
  const data = {
    ...where,
    dedup_key: input.dedupKey,
    event: input.event ?? null,
    payload: input.payload,
  };
  const spent = async (db: Pick<Prisma.TransactionClient, 'inboundEvent'>) =>
    (await db.inboundEvent.count({ where: { ...where, received_at: { gt: budget.since } } })) >=
    budget.max;

  // Without a lock first: a repeat and a spent budget are the common answers.
  const seen = await getPrisma().inboundEvent.findUnique({ where: key, select: { id: true } });
  if (seen) return { id: seen.id, duplicate: true };
  if (await spent(getPrisma())) return { limited: true };

  if (!budget.strict) {
    try {
      const row = await getPrisma().inboundEvent.create({ data, select: { id: true } });
      return { id: row.id, duplicate: false };
    } catch (error: unknown) {
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      const existing = await getPrisma().inboundEvent.findUnique({
        where: key,
        select: { id: true },
      });
      if (!existing) throw error;
      return { id: existing.id, duplicate: true };
    }
  }

  try {
    return await getPrisma().$transaction(
      async tx => {
        const [{ locked }] = await tx.$queryRaw<
          { locked: boolean }[]
        >`SELECT pg_try_advisory_xact_lock(hashtextextended(${`inbound:${input.source}:${input.scopeId}`}, 0)) AS locked`;
        if (!locked) return { limited: true };
        const existing = await tx.inboundEvent.findUnique({ where: key, select: { id: true } });
        if (existing) return { id: existing.id, duplicate: true };
        if (await spent(tx)) return { limited: true };
        const row = await tx.inboundEvent.create({ data, select: { id: true } });
        return { id: row.id, duplicate: false };
      },
      { maxWait: 2_000, timeout: 5_000 }
    );
  } catch (error: unknown) {
    // No connection in time: the database is busy, most likely with this
    // sender's own burst. The sender tries again.
    if ((error as { code?: string })?.code === 'P2028') return { limited: true };
    throw error;
  }
}

export function findById(id: string) {
  return getPrisma().inboundEvent.findUnique({ where: { id } });
}

/** The run for this delivery was started. */
export async function markDispatched(id: string): Promise<void> {
  await getPrisma().inboundEvent.updateMany({
    where: { id, dispatched_at: null },
    data: { dispatched_at: new Date() },
  });
}

/** Deliveries stored before `before` whose run was never started, oldest first. */
export function findUndispatched(before: Date, limit: number) {
  return getPrisma().inboundEvent.findMany({
    where: { dispatched_at: null, received_at: { lt: before } },
    orderBy: { received_at: 'asc' },
    take: limit,
    select: { id: true, source: true },
  });
}

/**
 * Drop deliveries stored before `before`. `undispatched` is how many of them
 * never had a run started: lost, and worth an alarm.
 */
export async function prune(before: Date): Promise<{ count: number; undispatched: number }> {
  const undispatched = await getPrisma().inboundEvent.count({
    where: { dispatched_at: null, received_at: { lt: before } },
  });
  const { count } = await getPrisma().inboundEvent.deleteMany({
    where: { received_at: { lt: before } },
  });
  return { count, undispatched };
}
