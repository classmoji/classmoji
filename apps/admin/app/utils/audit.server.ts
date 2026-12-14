import type { Prisma } from '@classmoji/database/client';
import { deterministicAuditId, type PlatformAuditRow } from '@classmoji/services/audit';
import { prisma } from '~/utils/db.server';

/**
 * Reads of a list of people or classrooms (and of Home, which lists the
 * latest people and classrooms), of the ⌘K search, and of the LTI installs and
 * course links (whose proof and bind launches name LMS users). Counts and the
 * shape of the filter only: never the search text or the rows shown.
 */
export const LIST_VIEW_ACTIONS = [
  'people.list.view',
  'classrooms.list.view',
  'home.view',
  'search.view',
  'lti.installs.view',
  'lti.course_links.view',
] as const;
export type ListViewAction = (typeof LIST_VIEW_ACTIONS)[number];

/** Every page-view row: hidden from the activity log's default list, as the opened pages are. */
export const VIEW_ACTIONS = ['user.view', 'classroom.view', ...LIST_VIEW_ACTIONS] as const;

/** The LTI registry's changes (routes/_shell.ops.lti*): ids, codes and counts in `data`. */
export type LtiAuditAction =
  | 'lti.platform.create'
  | 'lti.platform.update'
  | 'lti.platform.replay_check'
  | 'lti.platform.disable'
  | 'lti.install.approve'
  | 'lti.install.disable'
  | 'lti.install.delete'
  | 'lti.install.prerollout_keys'
  | 'lti.course_link.approve'
  | 'lti.course_link.reject'
  | 'lti.course_link.disable'
  | 'lti.key.create';
export type LtiAuditTarget =
  | 'lti_platform'
  | 'lti_install'
  | 'lti_installs'
  | 'lti_course_link'
  | 'lti_course_links'
  | 'lti_tool_key';

/** One platform audit row, as the admin app names its parts. */
export interface PlatformAuditEntry {
  actorId: string;
  action:
    | 'impersonate.request'
    | 'delivery.toggle'
    | 'delivery.bulk'
    | 'user.view'
    | 'classroom.view'
    | ListViewAction
    | 'export'
    | 'gitlab_instance.approve'
    | 'gitlab_instance.reject'
    | 'gitlab_instance.toggle'
    | 'gitlab_instance.credentials'
    | 'address.support_change.issue'
    | LtiAuditAction;
  targetType:
    | 'user'
    | 'users'
    | 'classroom'
    | 'classrooms'
    | 'home'
    | 'search'
    | 'gitlab_instance'
    | LtiAuditTarget;
  targetId?: string | null;
  classroomId?: string | null;
  data?: Prisma.InputJsonValue;
}

/**
 * The `platform_audit_logs` row `entry` stands for, for a service that saves
 * it in one transaction with the change it records (the Gitlab instance
 * switches: `gitlabInstance.approve(id, { audit })`).
 */
export const platformAuditRow = (entry: PlatformAuditEntry): PlatformAuditRow => ({
  actor_id: entry.actorId,
  action: entry.action,
  target_type: entry.targetType,
  target_id: entry.targetId ?? null,
  classroom_id: entry.classroomId ?? null,
  data: entry.data ?? {},
});

/**
 * Writes one platform audit row (see PlatformAuditLog). Awaited by callers:
 * an action that cannot be recorded does not happen. It returns the Prisma
 * query itself, so an action that changes data passes it, with that change,
 * to `prisma.$transaction([...])`: both are saved or neither is. Feedback
 * actions never come through here (decided for #739).
 */
export const platformAudit = (entry: PlatformAuditEntry) =>
  prisma.platformAuditLog.create({
    data: {
      actor_id: entry.actorId,
      action: entry.action,
      target_type: entry.targetType,
      target_id: entry.targetId ?? null,
      classroom_id: entry.classroomId ?? null,
      data: entry.data,
    },
  });

/**
 * A staff read of other people's data, audited once per admin, target and
 * 10 minutes so reloads and tab switches don't flood the log.
 */
export const auditView = async (entry: {
  actorId: string;
  action: 'user.view' | 'classroom.view';
  targetType: 'user' | 'classroom';
  targetId: string;
  classroomId?: string | null;
  data?: Prisma.InputJsonValue;
}) => {
  const recent = await prisma.platformAuditLog.findFirst({
    where: {
      actor_id: entry.actorId,
      action: entry.action,
      target_id: entry.targetId,
      created_at: { gte: new Date(Date.now() - 10 * 60 * 1000) },
    },
    select: { id: true },
  });
  if (!recent) await platformAudit(entry);
};

/** One filter of a list view, as recorded: a short code, a number or a switch. */
export type ListViewFilter = readonly [name: string, value: string | number | boolean | null];

/** `YYYY-MM-DDTHH:MM`, the UTC minute a search row stands for. */
const utcMinute = (at: string) => at.slice(0, 16);

/**
 * A staff read of a list that names people across classrooms (the people and
 * classrooms lists, Home), written before the data is handed over and awaited,
 * as `auditView` is, so a read whose row cannot be written fails. Nothing for a
 * HEAD request, which hands nothing over. `data` is the results' counts, the
 * filters and the search's length (`query_length`), never its text.
 *
 * Without a search, one row per load. With one, the list reloads as the admin
 * types, so the loads of one minute with the same view (every filter but the
 * search: page, chip, provider, sort, direction, in the order given) share ONE
 * row: its id is derived from the action, the admin, the UTC minute and those
 * filters (`deterministicAuditId`), and each load replaces its `data` with its
 * own, adding to `loads`, so the row describes the list the admin ended on.
 */
export const auditListView = async (
  request: Request,
  entry: {
    actorId: string;
    action: Exclude<ListViewAction, 'search.view'>;
    targetType: 'users' | 'classrooms' | 'home' | 'lti_installs' | 'lti_course_links';
    /** Every filter but the search, in a fixed order (with a search, the row's key). */
    filters: readonly ListViewFilter[];
    /** What the load found: the rows shown and the matches in all. */
    results?: { rows: number; total: number };
    /** The search's length; 0 or absent when there is none. */
    queryLength?: number;
  },
  now = new Date()
) => {
  if (request.method === 'HEAD') return;
  const queryLength = entry.queryLength ?? 0;
  const data = {
    ...entry.results,
    ...Object.fromEntries(entry.filters),
    ...(entry.queryLength === undefined ? {} : { query_length: queryLength }),
  };
  if (queryLength === 0) {
    await platformAudit({
      actorId: entry.actorId,
      action: entry.action,
      targetType: entry.targetType,
      data,
    });
    return;
  }
  const at = now.toISOString();
  const id = await deterministicAuditId([
    entry.action,
    entry.actorId,
    utcMinute(at),
    entry.filters,
  ]);
  // `created_at` is a UTC wall time (timestamp without time zone): the
  // minute's first load. A later load keeps it and replaces `data`.
  await prisma.$executeRaw`
    INSERT INTO platform_audit_logs ("id", "actor_id", "action", "target_type", "data", "created_at")
    VALUES (${id}, ${entry.actorId}, ${entry.action}, ${entry.targetType},
            ${JSON.stringify({ ...data, loads: 1 })}::jsonb,
            ${at}::timestamptz AT TIME ZONE 'UTC')
    ON CONFLICT ("id") DO UPDATE SET
      "data" = EXCLUDED."data" || jsonb_build_object(
        'loads', COALESCE((platform_audit_logs."data"->>'loads')::int, 1) + 1)`;
};

/**
 * A ⌘K search: at most ONE row per admin and UTC minute, however many
 * queries the palette sends while they type. Its id is derived from the
 * admin and the minute (`deterministicAuditId`), and each further search that
 * minute adds to its `queries` (`data: { queries }`: neither the text nor what
 * it found). Awaited and throwing like the other reads; nothing for HEAD.
 */
export const auditSearch = async (request: Request, actorId: string, now = new Date()) => {
  if (request.method === 'HEAD') return;
  const at = now.toISOString();
  const id = await deterministicAuditId(['search.view', actorId, utcMinute(at)]);
  // `created_at` is a UTC wall time (timestamp without time zone).
  await prisma.$executeRaw`
    INSERT INTO platform_audit_logs ("id", "actor_id", "action", "target_type", "data", "created_at")
    VALUES (${id}, ${actorId}, 'search.view', 'search', ${JSON.stringify({ queries: 1 })}::jsonb,
            ${at}::timestamptz AT TIME ZONE 'UTC')
    ON CONFLICT ("id") DO UPDATE SET
      "data" = jsonb_build_object(
        'queries', COALESCE((platform_audit_logs."data"->>'queries')::int, 1) + 1)`;
};
