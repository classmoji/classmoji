import getPrisma from '@classmoji/database';
import { Prisma, type AuditLogAction, type Role } from '@classmoji/database/client';
import { reportError } from '@classmoji/utils/error-report';
import type { AuditResourceType } from './auditResourceTypes.ts';

export * from './auditResourceTypes.ts';

// Valid AuditLogAction values from Prisma schema
const VALID_ACTIONS = [
  'CREATE',
  'UPDATE',
  'DELETE',
  'ACCESS_DENIED',
  'VIEW',
  // Live editing: joining/leaving a room, and each checkpoint push of a doc.
  'COLLAB_JOIN',
  'COLLAB_LEAVE',
  'COLLAB_CHECKPOINT',
] satisfies AuditLogAction[];
// Valid Role values from Prisma schema
const VALID_ROLES = ['OWNER', 'TEACHER', 'STUDENT', 'ASSISTANT'];

/**
 * Read-class actions: a repeat of the same read is counted on the row it
 * repeats (`count`) instead of becoming a row of its own. Every other action
 * (CREATE, UPDATE, DELETE, COLLAB_CHECKPOINT) is a change, and every change
 * is its own row.
 */
const COUNTED_ACTIONS: ReadonlySet<AuditLogAction> = new Set<AuditLogAction>([
  'VIEW',
  'ACCESS_DENIED',
  'COLLAB_JOIN',
  'COLLAB_LEAVE',
]);

/** How long after a read's FIRST occurrence a repeat still counts on its row. */
export const REPEAT_WINDOW_MS = 5 * 1000;

/**
 * A row's `data`: `tool` names the surface that wrote it (`web:…`, the MCP
 * tool's name, `gate`, …); the rest is ids, codes, values and counts.
 */
export type AuditRowData = { tool: string } & Prisma.InputJsonObject;

/**
 * One `audit_logs` row, as `create` and `record` take it: always a person's
 * (a row without a user is a system row, written only by `recordSystem`).
 */
export interface AuditLogData {
  user_id: string;
  classroom_id: string;
  /**
   * The actor's role in the classroom. `null` only on ACCESS_DENIED; every
   * other action needs one. A refusal of someone who holds no role in the
   * classroom is recorded with `recordNonMemberRefusal`, not here.
   */
  role: string | null;
  /** What the row is about, in the audit vocabulary (`AUDIT_RESOURCE_TYPES`). */
  resource_type: AuditResourceType;
  resource_id?: string | number | null;
  action: AuditLogAction;
  /** Always an object naming its surface in `tool`; a row without one is refused. */
  data: AuditRowData;
}

/**
 * The one line a row that could not be written leaves in the logs, so a
 * missing row can be found and explained: `audit_miss {"reason":…,"row":…}`.
 * `row` is the payload the writer was asked to record.
 */
export function logAuditMiss(reason: string, row: unknown): void {
  let line: string;
  try {
    line = JSON.stringify({ reason, row });
  } catch {
    line = JSON.stringify({ reason, row: String(row) });
  }
  console.error('audit_miss', line);
}

/**
 * What an error report may say about a row: its action, resource type and the
 * `data.tool` that names the surface. Never the row itself (data can carry
 * ids of other people, lengths, and whatever a caller put there). An action
 * outside the schema's set is caller input, so only a known one is a tag.
 */
function rowTags(input: unknown) {
  const row = (input && typeof input === 'object' ? input : {}) as {
    action?: unknown;
    resource_type?: unknown;
    data?: unknown;
  };
  const tool =
    row.data && typeof row.data === 'object' && !Array.isArray(row.data)
      ? (row.data as { tool?: unknown }).tool
      : undefined;
  return {
    action:
      typeof row.action === 'string' && (VALID_ACTIONS as string[]).includes(row.action)
        ? row.action
        : undefined,
    resource_type: typeof row.resource_type === 'string' ? row.resource_type : undefined,
    tool: typeof tool === 'string' ? tool : undefined,
  };
}

/** Why a row was dropped for its input, as a closed set (the reason text quotes the input). */
type RefusalCode =
  | 'missing_classroom'
  | 'missing_user'
  | 'invalid_action'
  | 'missing_role'
  | 'invalid_role'
  | 'invalid_input'
  | 'system_marker'
  | 'missing_source'
  | 'missing_tool';

/**
 * A row that should exist was dropped for its input (a bug in the caller,
 * seen only in production, where it does not throw): one warning, with a
 * fixed reason code and never the row.
 */
function reportSkipped(code: RefusalCode, row: unknown): void {
  reportError(new Error(`Audit row not written: ${code}`), {
    surface: 'audit.skipped',
    level: 'warning',
    tags: { ...rowTags(row), reason: code },
  });
}

/** One `platform_audit_logs` row, as `recordPlatformAudit` takes it. */
export interface PlatformAuditRow {
  actor_id: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  classroom_id: string | null;
  data: Prisma.InputJsonValue;
}

/**
 * `recordPlatformAudit` over any writer (tests run the real rule over a writer
 * that fails).
 */
export async function recordPlatformAuditWith(
  write: (row: PlatformAuditRow) => Promise<unknown>,
  row: PlatformAuditRow
): Promise<AuditRecordResult> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await write(row);
      return { written: true };
    } catch (error) {
      lastError = error;
    }
  }
  const reason = `platform audit write failed: ${errorText(lastError)}`;
  // Once per row that is finally not written; a failure the retry recovered
  // is not reported.
  reportError(lastError, {
    surface: 'audit.write',
    tags: { action: row.action, resource_type: row.target_type, table: 'platform_audit_logs' },
  });
  logAuditMiss(reason, row);
  return { written: false, reason };
}

/**
 * Record one platform audit row for something that has ALREADY happened (a
 * password reset's ended app connections, say), with `record`'s failure
 * policy: a database error is tried once more; if that fails too, one
 * `audit_miss` line names the reason and the row, and the result says
 * `{ written: false }`. It never throws, so the action is never turned into
 * a failure by its row. Any error is retried, as by `record`: when the first
 * insert was saved but its acknowledgement was lost (the connection dropped
 * after the commit), the retry writes the row a second time.
 *
 * A change that must not stand without its row writes the row with the
 * change instead, in one transaction (a classroom deletion, the admin app's
 * content-delivery switches).
 */
export const recordPlatformAudit = (row: PlatformAuditRow): Promise<AuditRecordResult> =>
  recordPlatformAuditWith(data => getPrisma().platformAuditLog.create({ data }), row);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The messages of a failure to get a connection at all (pgClient.ts: the
 * connect wrapper, the client's own connect timer, the pool's wait, pg's
 * connection timeout): the statement was never sent.
 */
const NOT_SENT_MESSAGES = new Set([
  'Connection failed while connecting',
  'timeout expired',
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
]);

/** The SQLSTATE the database answered a failed statement with, if it did. */
function sqlStateOf(error: unknown): string | null {
  const meta = (error as { meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } })
    ?.meta;
  const code = meta?.driverAdapterError?.cause?.originalCode;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}

/**
 * Whether `error` proves that a single statement wrote nothing AND that
 * running it again may succeed, so a retry cannot apply it twice:
 *
 *  - no connection was ever made (the statement was not sent), or
 *  - the database answered the statement with an error (a statement run on
 *    its own is rolled back when it fails), other than one that will fail
 *    the same way again: data (22), integrity (23, an unknown user or
 *    classroom) and syntax or access (42).
 *
 * Anything else, a connection lost while the statement ran included, may
 * have been committed, and is not retried. So are the errors of a session
 * the server ended (connection exceptions, 08, and the server shutting down
 * or refusing connections, 57P), where when the statement stopped is not
 * known, and error shapes this does not know (the Worker's database binding,
 * say).
 */
export function failedWithoutWriting(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 4; depth++) {
    if (e instanceof Error && NOT_SENT_MESSAGES.has(e.message)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  const state = sqlStateOf(error);
  if (!state || state.startsWith('57P')) return false;
  return !['08', '22', '23', '42'].includes(state.slice(0, 2));
}

/**
 * A row's `data` with `impersonated_by` (the platform admin's user id) added
 * when the action was taken while that admin was viewing as the user ("View
 * as"); unchanged otherwise, so a row written outside View as has no such key.
 * Every funnel that writes rows for a request runs its `data` through this,
 * so the key is set in one place per surface. A non-object `data` is kept
 * under `value` rather than lose the admin.
 */
export function withImpersonator<T extends object>(
  data: T,
  impersonatedBy: string | null | undefined
): T & { impersonated_by?: string };
export function withImpersonator(data: unknown, impersonatedBy: string | null | undefined): unknown;
export function withImpersonator(
  data: unknown,
  impersonatedBy: string | null | undefined
): unknown {
  if (typeof impersonatedBy !== 'string' || !impersonatedBy) return data;
  if (data === undefined || data === null) return { impersonated_by: impersonatedBy };
  if (typeof data === 'object' && !Array.isArray(data)) {
    return { ...(data as Record<string, unknown>), impersonated_by: impersonatedBy };
  }
  return { value: data, impersonated_by: impersonatedBy };
}

/** The `data` a non-member's refusal row carries (plus the admin under View as). */
const nonMemberRefusalData = (impersonatedBy: string | null) =>
  JSON.stringify(
    impersonatedBy
      ? { reason: 'not_classroom_member', tool: 'gate', impersonated_by: impersonatedBy }
      : { reason: 'not_classroom_member', tool: 'gate' }
  );

/**
 * A deterministic row id for `key`: a SHA-256 of its JSON, laid out as a UUID
 * (version 8), so every write with the same key lands on the same row (with
 * `ON CONFLICT (id)`). The audit tables' ids are text holding UUIDs; this
 * keeps that shape. Web Crypto only, so it runs on Node and on Workers.
 */
export async function deterministicAuditId(key: readonly unknown[]): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(key))
  );
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(
    ''
  );
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The id of a person's refusal row in a classroom on one UTC day
 * (`deterministicAuditId` of the three), so every refusal that day lands on
 * the same row. A refusal while a platform admin was viewing as the person
 * also hashes that admin's id, so it lands on a row of its own (one per
 * person, classroom, day and admin); without one the key is the three alone,
 * as it always was.
 */
const nonMemberRefusalId = (
  userId: string,
  classroomId: string,
  day: string,
  impersonatedBy: string | null
) =>
  deterministicAuditId(
    impersonatedBy
      ? ['not_classroom_member', userId, classroomId, day, impersonatedBy]
      : ['not_classroom_member', userId, classroomId, day]
  );

/**
 * Record that a signed-in person who holds no role in a classroom was
 * refused there: ONE `ACCESS_DENIED` row per person, classroom and UTC day,
 * with a fixed shape (null role, resource_type CLASSROOM, resource_id the
 * classroom, data `{ reason: 'not_classroom_member', tool: 'gate' }`) and
 * nothing taken from the request. A further refusal that day raises the
 * row's `count` and moves `updated_at` to it; `timestamp` stays the first.
 *
 * `impersonatedBy`: the platform admin viewing as the person, when the
 * refused session is a "View as" one. The row's data then also carries
 * `impersonated_by`, and it is a row of its own for that admin, never counted
 * on the person's own.
 *
 * One statement, `INSERT … ON CONFLICT (id) DO UPDATE` on an id derived from
 * the three, so parallel refusals add up on the one row. Never throws: a
 * failed write (an unknown user or classroom, the database away) leaves one
 * `audit_miss` line. A failure is tried once more only when it proves the
 * statement wrote nothing (`failedWithoutWriting`: no connection was made, or
 * the database refused the statement for a reason a retry can get past); a
 * connection lost mid-statement may already have counted the refusal, so it
 * is not retried and leaves its `audit_miss` line. Writes nothing without a
 * user id and a classroom id.
 *
 * `now` is for tests; the gates leave it out.
 */
export async function recordNonMemberRefusal(
  {
    userId,
    classroomId,
    impersonatedBy,
  }: { userId: string; classroomId: string; impersonatedBy?: string | null },
  { now = new Date() }: { now?: Date } = {}
): Promise<void> {
  const by = typeof impersonatedBy === 'string' && impersonatedBy ? impersonatedBy : null;
  const data = nonMemberRefusalData(by);
  const row = {
    user_id: userId,
    classroom_id: classroomId,
    role: null,
    action: 'ACCESS_DENIED',
    resource_type: 'CLASSROOM' satisfies AuditResourceType,
    resource_id: classroomId,
    data: JSON.parse(data) as unknown,
  };
  if (!userId || !classroomId) {
    logAuditMiss(!userId ? 'missing user_id' : 'missing classroom_id', row);
    // Reported in production only, as `refuse` reports (outside it, a
    // developer reads the line above).
    if (process.env.NODE_ENV === 'production') {
      reportSkipped(!userId ? 'missing_user' : 'missing_classroom', row);
    }
    return;
  }
  const at = now.toISOString();
  const upsert = async () => {
    const id = await nonMemberRefusalId(userId, classroomId, at.slice(0, 10), by);
    // `timestamp` and `updated_at` are UTC wall times (timestamp without time
    // zone), written from `now` so the row does not depend on the session's zone.
    await getPrisma().$executeRaw`
      INSERT INTO audit_logs
        ("id", "classroom_id", "user_id", "role", "action", "resource_type", "resource_id",
         "data", "count", "timestamp", "updated_at")
      VALUES
        (${id}, ${classroomId}, ${userId}, NULL, 'ACCESS_DENIED', 'CLASSROOM', ${classroomId},
         ${data}::jsonb, 1,
         ${at}::timestamptz AT TIME ZONE 'UTC', ${at}::timestamptz AT TIME ZONE 'UTC')
      ON CONFLICT ("id") DO UPDATE SET
        "count" = audit_logs."count" + 1,
        "updated_at" = GREATEST(audit_logs."updated_at", EXCLUDED."updated_at")`;
  };
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await upsert();
      return;
    } catch (error) {
      lastError = error;
      // The statement adds one to `count`: tried again only when the failure
      // proves the first try wrote nothing, so one refusal is never counted
      // twice.
      if (!failedWithoutWriting(error)) break;
    }
  }
  reportError(lastError, { surface: 'audit.write', tags: rowTags(row) });
  logAuditMiss(`non-member refusal write failed: ${errorText(lastError)}`, row);
}

/** `code` of the error `create` throws for invalid input outside production. */
export const AUDIT_INPUT_INVALID = 'AUDIT_INPUT_INVALID';

/**
 * The row `create` was given is not a valid row (no classroom or user, an
 * unknown role or action): a bug in the caller, not a failed write. Thrown
 * only outside production.
 */
export class AuditInputError extends Error {
  readonly code = AUDIT_INPUT_INVALID;
  constructor(reason: string) {
    super(`Audit row not written: ${reason}`);
    this.name = 'AuditInputError';
  }
}

/** Whether `error` is `create`'s input refusal (by its code, so any copy of this module counts). */
export function isAuditInputError(error: unknown): error is AuditInputError {
  return (
    error instanceof AuditInputError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === AUDIT_INPUT_INVALID)
  );
}

/**
 * Invalid input: outside production a bug to fix now, so it throws; in
 * production the caller's action has already happened, so the miss is logged,
 * reported as `audit.skipped` (a row that should exist does not), and the
 * call returns null.
 */
function refuse(reason: string, code: RefusalCode, row: AuditLogData | SystemAuditLogData): null {
  if (process.env.NODE_ENV !== 'production') {
    throw new AuditInputError(reason);
  }
  logAuditMiss(reason, row);
  reportSkipped(code, row);
  return null;
}

/**
 * `data` as the database will hand it back: JSON round-tripped (undefined
 * keys dropped, Dates as strings), with every kind of "no data" as null.
 */
function storedForm(data: unknown): unknown {
  if (data === undefined || data === null) return null;
  return JSON.parse(JSON.stringify(data)) ?? null;
}

/** Deep equality of two JSON values; object key order does not matter. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((item, i) => jsonEqual(item, other[i]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(key => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
}

/**
 * Record one audit row.
 *
 * A change (CREATE, UPDATE, DELETE, COLLAB_CHECKPOINT) always inserts a row.
 *
 * A read-class row (VIEW, ACCESS_DENIED, COLLAB_JOIN, COLLAB_LEAVE) is first
 * compared with the newest row for the same user, classroom, resource_type
 * and resource_id, whatever that row's action. When that row has the same
 * action, role and data (deep equal) and was FIRST written less than
 * REPEAT_WINDOW_MS ago, its `count` goes up by one (and `updated_at` with
 * it); otherwise a new row is inserted. So A, B, A is three rows, a poller
 * repeating one read gets a new row every window rather than one row that
 * grows forever, and an impersonated read never folds into the person's own
 * (their data differs in `impersonated_by`). Two writers racing can produce
 * an extra row; neither is ever dropped.
 *
 * Invalid input (no classroom or user, no `data.tool` naming the surface, an
 * unknown role or action, a missing role on anything but ACCESS_DENIED, a
 * `data.actor` of 'system', which only a system row carries) throws outside
 * production and, in production, logs one `audit_miss` line and returns null.
 * A row without a user is written only by `recordSystem`.
 */
export const create = async (data: AuditLogData) => {
  const { user_id, classroom_id, role, resource_type, resource_id, action } = data;

  if (!classroom_id) return refuse('missing classroom_id', 'missing_classroom', data);
  // Always refused here, marker or not: only `recordSystem` writes a row
  // without a user.
  if (!user_id) return refuse('missing user_id', 'missing_user', data);
  const tool =
    data.data && typeof data.data === 'object' && !Array.isArray(data.data)
      ? (data.data as { tool?: unknown }).tool
      : undefined;
  if (typeof tool !== 'string' || !tool) return refuse('missing data.tool', 'missing_tool', data);
  if (hasSystemMarker(data.data)) {
    return refuse(
      `a row with a user cannot carry data.actor "${SYSTEM_ACTOR}"`,
      'system_marker',
      data
    );
  }
  if (!VALID_ACTIONS.includes(action)) {
    return refuse(`invalid action "${action}"`, 'invalid_action', data);
  }

  if (role === null) {
    if (action !== 'ACCESS_DENIED') {
      return refuse(`missing role on ${action}`, 'missing_role', data);
    }
  } else if (typeof role !== 'string' || !role) {
    return refuse('missing role', 'missing_role', data);
  } else if (!VALID_ROLES.includes(role)) {
    return refuse(`invalid role "${role}"`, 'invalid_role', data);
  }

  const normalizedResourceId =
    resource_id === null || resource_id === undefined ? null : String(resource_id);
  const normalizedRole = role as Role | null;

  const auditData: Prisma.AuditLogUncheckedCreateInput = {
    user_id,
    classroom_id,
    role: normalizedRole,
    resource_type,
    resource_id: normalizedResourceId,
    action,
  };
  auditData.data = data.data;

  const prisma = getPrisma();
  if (!COUNTED_ACTIONS.has(action)) return prisma.auditLog.create({ data: auditData });

  // Only the newest row inside the window can take the repeat: a newest row
  // older than the window means a new row anyway. `user_id` is a non-empty
  // string here (refused above otherwise), so this is `user_id = $1` and never
  // matches a system row, whose user is null. Two rows sharing the
  // newest timestamp have no order between them, so neither is "the last".
  const recent = await prisma.auditLog.findMany({
    where: {
      user_id,
      classroom_id,
      resource_type,
      resource_id: normalizedResourceId,
      timestamp: { gt: new Date(Date.now() - REPEAT_WINDOW_MS) },
    },
    orderBy: { timestamp: 'desc' },
    take: 2,
    select: { id: true, action: true, role: true, data: true, timestamp: true },
  });
  const [last, before] = recent;
  const lastIsAlone = last && !(before && before.timestamp.getTime() === last.timestamp.getTime());

  let newData: unknown;
  try {
    newData = storedForm(data.data);
  } catch {
    newData = undefined; // not JSON-serializable: never equal, so a new row
  }

  if (
    last &&
    lastIsAlone &&
    newData !== undefined &&
    last.action === action &&
    last.role === normalizedRole &&
    jsonEqual(storedForm(last.data), newData)
  ) {
    try {
      return await prisma.auditLog.update({
        where: { id: last.id },
        data: { count: { increment: 1 } },
      });
    } catch (error) {
      // The row went away in between (its classroom deleted, say): insert.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025')) {
        throw error;
      }
    }
  }

  return prisma.auditLog.create({ data: auditData });
};

/** What `record` did: the row is in the log, or it is not (and a line says why). */
export type AuditRecordResult = { written: true } | { written: false; reason: string };

/**
 * `record` over any writer with `create`'s contract (a row, or null when the
 * input was refused and already logged; a throw on a database error). The
 * writer is a parameter so tests can run the real rule over a fake `create`.
 */
export async function recordWith<Row>(
  write: (row: Row) => Promise<unknown>,
  row: Row
): Promise<AuditRecordResult> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const written = await write(row);
      // null: `create` refused the input in production and logged the miss.
      if (written === null) return { written: false, reason: 'invalid input' };
      return { written: true };
    } catch (error) {
      if (isAuditInputError(error)) {
        // A bug in the caller: the developer hears about it.
        if (process.env.NODE_ENV !== 'production') throw error;
        logAuditMiss(error.message, row);
        reportSkipped('invalid_input', row);
        return { written: false, reason: error.message };
      }
      lastError = error;
    }
  }
  const reason = `audit write failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`;
  logAuditMiss(reason, row);
  // Once per row that is finally not written; a failure the retry recovered
  // is not reported.
  reportError(lastError, {
    surface: 'audit.write',
    tags: rowTags(row),
  });
  return { written: false, reason };
}

/**
 * Record one audit row for something that has ALREADY happened: the way every
 * caller writes a row after its change. A database error is tried once more;
 * if that fails too, one `audit_miss` line names the reason and the row, and
 * the result says `{ written: false }`. It never throws for a failed write, so
 * the caller answers as it would have: the change stands and the person is
 * told what happened to it, not that the log line failed.
 *
 * Invalid input is a bug in the caller, not a failed write: outside production
 * it throws (`AuditInputError`); in production `create` has already logged it
 * and the result is `{ written: false }`.
 *
 * Use `create` only where a failed write must stop what follows (a read that
 * is recorded before its data is handed over).
 */
export const record = (data: AuditLogData): Promise<AuditRecordResult> => recordWith(create, data);

// ─── Rows a scheduled job or a webhook writes (no user) ──────────────────────

/**
 * `data.actor` on a system row: one written by a scheduled job or a webhook,
 * with no person acting. Such a row has a null `user_id` and `role`, and
 * `data.tool` names the job or webhook. The database holds the rule both
 * ways (CHECK audit_logs_system_actor_check: a null user if and only if this
 * marker).
 */
export const SYSTEM_ACTOR = 'system';

/** Whether `data` carries `actor: 'system'` (the system-row marker). */
function hasSystemMarker(data: unknown): boolean {
  return (
    typeof data === 'object' &&
    data !== null &&
    !Array.isArray(data) &&
    (data as { actor?: unknown }).actor === SYSTEM_ACTOR
  );
}

/**
 * Whether a stored row is a system row (by its `data`, as the database
 * enforces it). Readers use it to print "System" and the row's `data.tool`
 * instead of a person.
 */
export const isSystemAuditData = (data: unknown): boolean => hasSystemMarker(data);

/**
 * The actions a system row may carry: changes only. A system row is never a
 * counted read, so it is always inserted and never merged with another row.
 * The database holds the same list (CHECK audit_logs_system_action_check,
 * migration 20261128120100_audit_logs_system_rows_shape): a change to it
 * needs a migration too.
 */
const SYSTEM_ACTIONS: ReadonlySet<AuditLogAction> = new Set<AuditLogAction>([
  'CREATE',
  'UPDATE',
  'DELETE',
  'COLLAB_CHECKPOINT',
]);

/** One system row, as `recordSystem` takes it. */
export interface SystemAuditInput {
  classroomId: string;
  action: AuditLogAction;
  resourceType: AuditResourceType;
  resourceId?: string | number | null;
  /** The Trigger.dev task id or the webhook's name; stored as `data.tool`. */
  source: string;
  /** Ids, codes, values and counts only: never names, emails or free text. */
  data?: Record<string, unknown>;
}

/** The `audit_logs` row of a system write: no user, no role, the marker in `data`. */
export interface SystemAuditLogData {
  user_id: null;
  classroom_id: string;
  role: null;
  resource_type: AuditResourceType;
  resource_id: string | null;
  action: AuditLogAction;
  data: Record<string, unknown>;
}

/**
 * The row `input` stands for: `data` is the caller's, then `actor: 'system'`
 * and `tool: <source>`, which the caller's data cannot override.
 */
export function systemAuditRow(input: SystemAuditInput): SystemAuditLogData {
  const extra: Record<string, unknown> =
    input.data === undefined || input.data === null
      ? {}
      : typeof input.data === 'object' && !Array.isArray(input.data)
        ? input.data
        : { value: input.data };
  return {
    user_id: null,
    classroom_id: input.classroomId,
    role: null,
    resource_type: input.resourceType,
    resource_id:
      input.resourceId === null || input.resourceId === undefined ? null : String(input.resourceId),
    action: input.action,
    data: { ...extra, actor: SYSTEM_ACTOR, tool: input.source },
  };
}

/**
 * Insert one system row: always a new row (never merged). Invalid input (no
 * classroom or source, an action that is not a change, a row not built by
 * `systemAuditRow`) is refused as `create` refuses: it throws outside
 * production and, in production, logs one `audit_miss` line and returns null.
 */
export const createSystem = async (row: SystemAuditLogData) => {
  if (!row.classroom_id) return refuse('missing classroom_id', 'missing_classroom', row);
  const tool = row.data && typeof row.data === 'object' ? row.data.tool : undefined;
  if (typeof tool !== 'string' || !tool) {
    return refuse('missing source on a system row', 'missing_source', row);
  }
  if (!SYSTEM_ACTIONS.has(row.action)) {
    return refuse(`invalid action "${row.action}" on a system row`, 'invalid_action', row);
  }
  if (row.user_id !== null || row.role !== null || !hasSystemMarker(row.data)) {
    return refuse('not a system row', 'invalid_input', row);
  }
  return getPrisma().auditLog.create({
    data: {
      user_id: null,
      classroom_id: row.classroom_id,
      role: null,
      resource_type: row.resource_type,
      resource_id: row.resource_id,
      action: row.action,
      data: row.data as Prisma.InputJsonObject,
    },
  });
};

/**
 * `recordSystem` over any writer with `createSystem`'s contract (see
 * `recordWith`), so tests can run the real rule over a writer that fails.
 */
export const recordSystemWith = (
  write: (row: SystemAuditLogData) => Promise<unknown>,
  input: SystemAuditInput
): Promise<AuditRecordResult> => recordWith(write, systemAuditRow(input));

/**
 * Record one row for a change a scheduled job or a webhook has ALREADY made,
 * with no person acting: `user_id` and `role` null, `data.actor` 'system' and
 * `data.tool` the `source` (the task id or webhook name). The one way to
 * write a row without a user; `create`, `record` and every surface's funnel
 * refuse one. The same failure policy as `record`: a database error is tried
 * once more, then one `audit_miss` line and `{ written: false }`; it never
 * throws for a failed write. Invalid input throws outside production.
 */
export const recordSystem = (input: SystemAuditInput): Promise<AuditRecordResult> =>
  recordSystemWith(createSystem, input);

// ─── Rows a shared service writes for its caller ─────────────────────────────

/**
 * Who a shared service acts for, when the service writes the audit row of its
 * own change (grading: grades, graders, late overrides, grade release,
 * submission delete). Routes and tools pass one instead of writing the row.
 *
 * `role` is the actor's classroom role as the caller's gate resolved it;
 * `tool` names the surface (`web:grades.add` on the web, the tool's name on
 * the MCP). `impersonatedBy` is the platform admin viewing as the actor ("View
 * as"); `clientId` and `via` are the MCP's (`via: 'mcp'`, the OAuth client).
 */
export interface AuditActor {
  userId: string;
  role: Role;
  tool: string;
  impersonatedBy?: string | null;
  clientId?: string | null;
  via?: string;
}

/**
 * An `AuditActor` read back from stored data (a background run's payload), or
 * null when `value` is not one: a user id, a classroom role and a tool, as
 * non-empty strings, and the optional fields as strings when present. Only
 * the actor's own fields are kept. A run that recorded nothing before keeps
 * recording nothing (no actor in its payload), and a payload that does not
 * hold a valid actor writes no row rather than fail the run after its change.
 */
export function parseAuditActor(value: unknown): AuditActor | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const actor = value as Record<string, unknown>;
  const text = (key: string) => typeof actor[key] === 'string' && (actor[key] as string).length > 0;
  const optional = (key: string) =>
    actor[key] === undefined || actor[key] === null || typeof actor[key] === 'string';
  if (!text('userId') || !text('tool') || !VALID_ROLES.includes(actor.role as string)) return null;
  if (!optional('impersonatedBy') || !optional('clientId') || !optional('via')) return null;
  return {
    userId: actor.userId as string,
    role: actor.role as Role,
    tool: actor.tool as string,
    ...(typeof actor.impersonatedBy === 'string' && actor.impersonatedBy
      ? { impersonatedBy: actor.impersonatedBy }
      : {}),
    ...(actor.clientId !== undefined ? { clientId: actor.clientId as string | null } : {}),
    ...(typeof actor.via === 'string' && actor.via ? { via: actor.via } : {}),
  };
}

/**
 * What a service did about the audit rows of one call: how many it wrote and
 * how many it owed but could not write (each left an `audit_miss` line). Both
 * are 0 when no row was owed: the call changed nothing, or its caller passed
 * `actor: null` (no person acting: a webhook, a background run).
 */
export interface ServiceAudit {
  written: number;
  missed: number;
}

/** No row owed. */
export const NO_SERVICE_AUDIT: ServiceAudit = Object.freeze({ written: 0, missed: 0 });

/** Two calls' audit outcomes, added up. */
export const addServiceAudit = (a: ServiceAudit, b: ServiceAudit): ServiceAudit => ({
  written: a.written + b.written,
  missed: a.missed + b.missed,
});

/** One row of a service's change, without who made it (the actor says that). */
export interface ActorAuditRow {
  classroomId: string;
  resourceType: AuditResourceType;
  resourceId?: string | null;
  action: AuditLogAction;
  /** Ids, codes, values and counts only: never names, emails or free text. */
  data?: Record<string, unknown>;
}

/**
 * The `audit_logs` row `row` stands for when `actor` made the change: the
 * actor's id and role, `data.tool` from the actor, and, when the actor has
 * them, `via`, `client_id` and `impersonated_by` (never from `row.data`).
 */
export function actorAuditRow(actor: AuditActor, row: ActorAuditRow): AuditLogData {
  const data: Record<string, unknown> = {
    ...(actor.via ? { via: actor.via } : {}),
    ...row.data,
    tool: actor.tool,
    ...(actor.clientId !== undefined ? { client_id: actor.clientId } : {}),
  };
  return {
    user_id: actor.userId,
    classroom_id: row.classroomId,
    role: actor.role,
    resource_type: row.resourceType,
    resource_id: row.resourceId ?? null,
    action: row.action,
    data: withImpersonator(data, actor.impersonatedBy) as AuditRowData,
  };
}

/**
 * `recordForActor` over any writer with `create`'s contract (see `recordWith`),
 * so tests can run the real rule over a writer that fails.
 */
export async function recordForActorWith(
  write: (row: AuditLogData) => Promise<unknown>,
  actor: AuditActor | null,
  row: ActorAuditRow
): Promise<ServiceAudit> {
  if (!actor) return NO_SERVICE_AUDIT;
  const { written } = await recordWith(write, actorAuditRow(actor, row));
  return written ? { written: 1, missed: 0 } : { written: 0, missed: 1 };
}

/**
 * Write the audit row of a change a shared service has ALREADY saved, for
 * `actor`, through `record` (a failed write is tried once more, then logged as
 * `audit_miss`; it never throws). `actor: null` writes nothing: the caller
 * acts for no person. Call it after the change commits, never inside its
 * transaction, and only when the call changed something.
 */
export const recordForActor = (
  actor: AuditActor | null,
  row: ActorAuditRow
): Promise<ServiceAudit> => recordForActorWith(create, actor, row);
