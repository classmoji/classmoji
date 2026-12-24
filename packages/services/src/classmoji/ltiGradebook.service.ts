/**
 * Gradebook sync for an LMS course link (Canvas): the course's roster, its
 * pairing with the classroom's students, and the LMS gradebook columns
 * Classmoji makes per published assignment. Scores reach those columns
 * through the grade passback (`ltiPassback.service.ts`): a column's grade
 * target is a grade target like a launch's.
 *
 * THE COURSE SYNC (`syncCourseLink`, the `lti-course-sync` task: daily for
 * every eligible link, and on demand)
 *   - Eligible: a `canvas` link, approved and switched on, its install
 *     approved and on, its platform on, with `gradebook_sync` on or in a
 *     Classmoji-accounts classroom. Never a Coursera link.
 *   - The roster (NRPS) keeps the course's learners (`#Learner`, no other
 *     context role or Instructor sub-role, not the test student). A complete
 *     read (every page, at least one active learner) also decides drops: a learner no longer listed as
 *     active is dropped; an unmatched dropped row is deleted, and a matched
 *     one is proposed to the OWNER for removal while its student is still a
 *     STUDENT here.
 *   - Matching (`matchRows`), for every row staff have not confirmed:
 *       * the classroom pairing of the row's key (a launch proved it) is the
 *         match (`launch`), except in an LMS-only classroom, where a
 *         launch-only account's pair is a `conflict` when a STUDENT here who
 *         is not launch-only matches the row's LMS email (verified or not)
 *         or LMS name; staff's pick of that launch-only account stands
 *         (`confirmed`), and a pick of anyone else is refused
 *         (`launch_paired`: the LMS user opened the class as that account);
 *       * otherwise a STUDENT holding the row's email, verified, is
 *         `proposed` when the names agree and a `conflict` when they differ;
 *       * a student named by two rows, or already matched by another row,
 *         is proposed for neither (`conflict`);
 *       * a proposal is flagged when its student launched in this course as
 *         another LMS user.
 *     The LMS email is kept only while a row is unmatched.
 *   - With `gradebook_sync` on: a column (an AGS line item tagged with the
 *     assignment id, `COLUMN_TAG`) for each published REPO, QUIZ and
 *     SUBMISSION assignment that has no column and is not placed in the course as an
 *     LMS item (a learner launched it there). An existing line item with
 *     that tag is adopted before any is made, so a run that died after the
 *     LMS made one makes no second. A column whose line item the LMS removed
 *     (`gone_at`, found by the passback's 404) is read again each run
 *     (bounded): one the LMS answers again (restored there) is sent to
 *     again. Staff may instead have one made again (`remakeColumns`).
 *   - Column targets: one per column and matched, not dropped row whose
 *     student is an accepted STUDENT here, unless that student has a launch
 *     target for the assignment on this link (the item they launched wins).
 *     A target whose student, LMS user or line item changed is made again
 *     (nothing sent yet), and each new one is queued.
 *
 * WHO (`rosterViewer`, the one rule the web screen and the MCP tools read):
 * the classroom's accepted OWNER and TEACHER read the roster and each grade
 * target's sync state; only the OWNER sees the LMS email and the drop
 * proposals; both confirm, pick and undo a match, ask for a sync now and
 * have a removed column made again. A pending invite reads nothing. The
 * surfaces add the mutation rule and refuse writes under View as (reads
 * answer as the viewed person). Turning `gradebook_sync` on or off is LTI setup
 * (`setCourseLinkGradebookSync`, below), gated by the surfaces as the other
 * course link switches. The LMS's columns are never renamed or deleted by
 * Classmoji: an assignment renamed, unpublished or deleted keeps its column
 * there, with the scores it holds (an unpublished one is sent nothing more; a
 * deleted one's column row goes with it).
 *
 * The LMS email of an unmatched row is cleared on a link that no longer syncs
 * (`clearIdleRosterEmails`, the daily run, and the switch turned off), as no
 * pull refreshes it there.
 *
 * Audit: a course sync that changed something writes one system row
 * (`LTI_ROSTER`, counts only); a match change, a sync request and a column
 * made again write the caller's row (`LTI_ROSTER`, ids only). The reads' VIEW rows are the
 * surfaces'. Nothing here logs or stores an email outside `lti_roster_members`.
 */

import getPrisma, { GIT_IDENTITY_PUBLIC } from '@classmoji/database';
import { Prisma, type LtiRosterMatch } from '@classmoji/database/client';
import { tasks } from '@trigger.dev/sdk';
import { reportError } from '@classmoji/utils/error-report';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  recordSystem,
  type AuditActor,
} from './audit.service.ts';
import { isTriggerConfigured } from '../helper/triggerConfig.ts';
import {
  AGS_LINEITEM_SCOPE,
  AgsError,
  createLineItem,
  findLineItem,
  lineItemExists,
  type AgsFetchSeams,
} from './ltiAgs.ts';
import { readRoles, isLearnerLaunch } from './ltiClaims.ts';
import {
  LTI_GRADE_SYNC_TASK_ID,
  queueGradeSync,
  syncTriggerOptions,
  withTimeLimit,
  TRIGGER_CALL_LIMIT_MS,
  type GradePair,
} from './ltiGradeQueue.ts';
import { countHit, lmsCallOrigin, releaseLimit } from './ltiLaunch.service.ts';
import { quizzesVisible as classroomQuizzesVisible } from './entitlement.service.ts';
import {
  gitUsername,
  openToStudents,
  scheduledForStudents,
  type WithGitAccounts,
} from '@classmoji/utils';
import { findClassroomGitProvider } from './classroomGitProvider.ts';
import { freeUnmatchedKeyInTx } from './ltiBlock.service.ts';
import { lockClassroomUserKey, lockCourseRoster as lockRoster } from './ltiLocks.ts';
import { maskAddress } from './ltiMask.ts';
import { readMemberships, type RosterEntry } from './ltiNrps.ts';
import { classTakesLti, ltiUserKey, platformStamp } from './lti.service.ts';

type Db = ReturnType<typeof getPrisma>;
type Tx = Prisma.TransactionClient;

export const LTI_COURSE_SYNC_TASK_ID = 'lti-course-sync';
export const LTI_ROSTER_DAILY_TASK_ID = 'lti-roster-daily';
/** The tag of every line item Classmoji makes; its `resourceId` is the assignment id. */
export const COLUMN_TAG = 'classmoji';
/** Columns one course sync makes at most; the rest wait for the next run. */
const COLUMNS_PER_RUN = 100;
/**
 * Columns the LMS may refuse in one course sync: each refused assignment is
 * skipped and the next one tried, until this many refusals end the run's
 * column making (an LMS refusing every column, such as a concluded course,
 * costs a few requests a run, not `COLUMNS_PER_RUN`).
 */
const COLUMN_REFUSALS_PER_RUN = 3;
/**
 * How long one course sync calls the LMS: past it the run reads and makes
 * nothing more (a roster read cut short is incomplete), writes what it did
 * and queues the targets it made. Below the task's `maxDuration` (15 min),
 * with room for one last request (`ltiFetch`'s 15 s, its token's as well)
 * and the writes after.
 */
const COURSE_SYNC_LMS_BUDGET_MS = 12 * 60_000;
const DAY_MS = 24 * 3600_000;
/** The `AgsError`s of a link's own setup, which end its column making at once. */
const LINK_WIDE_COLUMN_ERRORS = new Set(['no_tool_key', 'lineitems_bad_url']);
/**
 * Removed columns one course sync reads again at most, the longest unread
 * first: each read that still finds one gone moves it to the back.
 */
const GONE_RECHECKS_PER_RUN = 3;
/** How long the roster write may hold its transaction. */
const ROSTER_WRITE_TIMEOUT_MS = 60_000;

// ─── Refusals ─────────────────────────────────────────────────────────────────

export type GradebookRefusalCode =
  | 'not_found'
  | 'not_proposed'
  | 'not_a_student'
  | 'already_matched'
  | 'launch_match'
  | 'launch_paired'
  | 'not_eligible'
  | 'gradebook_off'
  | 'not_canvas'
  | 'self'
  | 'column_not_gone'
  | 'column_not_made';

const MESSAGES: Record<GradebookRefusalCode, string> = {
  not_found: 'No such LMS roster row or course link in this class.',
  not_proposed: 'That row has no proposed student to confirm.',
  not_a_student: 'That person is not a student in this class.',
  already_matched: 'That student is already matched to another learner of this LMS course.',
  launch_match:
    'That learner is matched by their own launch from the LMS; undo their LMS link to change it.',
  launch_paired:
    'This LMS learner already opened the class from the LMS under another account: only that ' +
    'account can be matched to them.',
  not_eligible:
    'This course does not sync with Classmoji: it needs an approved Canvas course link with ' +
    'gradebook sync on, or a class whose learners link their Classmoji accounts.',
  gradebook_off:
    'Gradebook sync is off for this course. The class owner can turn it on in Settings → LTI.',
  not_canvas: 'Gradebook sync is available for Canvas courses only.',
  self: 'You cannot change the LMS match of your own account.',
  column_not_gone:
    'That gradebook column is still in the LMS: only a column removed there is made again.',
  column_not_made:
    'Classmoji makes no column for that assignment now: students cannot see it, or a learner ' +
    'launched it as an item in the course.',
};

export class LtiGradebookRefusal extends Error {
  readonly code: GradebookRefusalCode;
  /** A row or link of another classroom (answered exactly like a missing one). */
  readonly foreign: boolean;
  constructor(
    code: GradebookRefusalCode,
    { foreign = false, message }: { foreign?: boolean; message?: string } = {}
  ) {
    super(message ?? MESSAGES[code]);
    this.name = 'LtiGradebookRefusal';
    this.code = code;
    this.foreign = foreign;
  }
}

const refuse = (code: GradebookRefusalCode, foreign = false): never => {
  throw new LtiGradebookRefusal(code, { foreign });
};

// ─── Who may see and do what ──────────────────────────────────────────────────

export interface RosterViewer {
  /** The caller's highest ACCEPTED staff role here, or null. */
  role: 'OWNER' | 'TEACHER' | null;
  /** The roster, each grade target's sync state, matches and "sync now". */
  canRead: boolean;
  /** The LMS email and the drop proposals. */
  isOwner: boolean;
}

/**
 * The one rule for the roster and the sync state, on every surface: the
 * caller's accepted OWNER or TEACHER membership (a pending invite counts for
 * nothing). Writes add the surface's mutation rule and its View as refusal.
 */
export async function rosterViewer(
  { classroomId, userId }: { classroomId: string; userId: string },
  db: Pick<Db, 'classroomMembership'> = getPrisma()
): Promise<RosterViewer> {
  const rows = await db.classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      user_id: userId,
      has_accepted_invite: true,
      role: { in: ['OWNER', 'TEACHER'] },
    },
    select: { role: true },
  });
  const role = rows.some(r => r.role === 'OWNER')
    ? 'OWNER'
    : rows.some(r => r.role === 'TEACHER')
      ? 'TEACHER'
      : null;
  return { role, canRead: role !== null, isOwner: role === 'OWNER' };
}

// ─── Eligibility ──────────────────────────────────────────────────────────────

const LINK_INCLUDE = {
  install: true,
  platform: true,
  classroom: {
    select: {
      id: true,
      lti_learner_accounts: true,
      status: true,
      is_archived: true,
      is_example: true,
    },
  },
} as const;

type LinkRow = Prisma.LtiCourseLinkGetPayload<{ include: typeof LINK_INCLUDE }>;

/**
 * Why a course link does not sync, or null when it does: not Canvas; the
 * link, its install or platform not approved or switched off; its classroom
 * not ACTIVE, archived or an example (`class_not_open`, the rule LTI setup
 * reads); neither gradebook sync nor Classmoji-accounts mode.
 */
export function courseSyncRefusal(
  link: LinkRow
): 'not_set_up' | 'not_canvas' | 'class_not_open' | 'off' | null {
  if (link.platform.kind !== 'canvas') return 'not_canvas';
  if (!classOpen(link)) return 'class_not_open';
  if (!linkSetUp(link)) return 'not_set_up';
  if (!link.gradebook_sync && link.classroom.lti_learner_accounts !== 'classmoji') return 'off';
  return null;
}

/**
 * The link as it stands now, with why it does not sync: a run reads it again
 * before it stores the roster and before each column, so one turned off (or
 * whose approval was taken back) meanwhile stops there.
 */
async function syncStands(
  db: Db | Tx,
  linkId: string
): Promise<{ refusal: SyncSkip | null; columns: boolean }> {
  const link = await db.ltiCourseLink.findUnique({ where: { id: linkId }, include: LINK_INCLUDE });
  if (!link) return { refusal: 'not_found', columns: false };
  const refusal = courseSyncRefusal(link);
  return { refusal, columns: refusal === null && link.gradebook_sync };
}

const classOpen = ({ classroom }: LinkRow) => classTakesLti(classroom);

const linkSetUp = (link: LinkRow) =>
  !!link.approved_at &&
  !link.disabled_at &&
  !!link.install.approved_at &&
  !link.install.disabled_at &&
  !link.platform.disabled_at;

/** Why the link's columns can be neither found again nor made. */
export type ColumnBlock = 'not_canvas' | 'class_not_open' | 'not_set_up' | 'gradebook_off';

/**
 * Every reason the link's removed columns can be neither found again nor
 * made (each named on its own, unlike `courseSyncRefusal`'s first one), in
 * that order; empty when the link makes columns.
 */
export function columnBlocks(link: LinkRow): ColumnBlock[] {
  const blocks: ColumnBlock[] = [];
  if (link.platform.kind !== 'canvas') blocks.push('not_canvas');
  if (!classOpen(link)) blocks.push('class_not_open');
  if (!linkSetUp(link)) blocks.push('not_set_up');
  if (!link.gradebook_sync) blocks.push('gradebook_off');
  return blocks;
}

/**
 * Every reason the link does not sync, each named on its own
 * (`courseSyncRefusal` names the first): its `columnBlocks`, except gradebook
 * sync being off in a class whose learners use Classmoji accounts, whose
 * roster syncs without it. Empty when the link syncs.
 */
export function syncBlocks(link: LinkRow): ColumnBlock[] {
  const rosterSyncs = link.classroom.lti_learner_accounts === 'classmoji';
  return columnBlocks(link).filter(block => block !== 'gradebook_off' || !rosterSyncs);
}

// ─── Names ────────────────────────────────────────────────────────────────────

/** A name's words, lowercased, without accents or punctuation, in order of sorting. */
const nameWords = (name: string | null | undefined): string =>
  (name ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .sort()
    .join(' ');

/** Whether two names are the same person's name (the same words, any order). */
export const namesAgree = (a: string | null | undefined, b: string | null | undefined) => {
  const left = nameWords(a);
  return left !== '' && left === nameWords(b);
};

// ─── Matching ─────────────────────────────────────────────────────────────────

export interface MatchStudent {
  id: string;
  name: string | null;
  email: string | null;
  emailVerified: boolean;
  launchOnly: boolean;
}

export interface MatchInput {
  /** The rows to match: their key, the pulled LMS name and email, and staff's confirmed match. */
  rows: {
    userKey: string;
    name: string | null;
    email: string | null;
    confirmedUserId: string | null;
    /** A held conflict's candidates: staff's match set aside, kept until staff act. */
    heldCandidateIds?: string[] | null;
  }[];
  /** The classroom's STUDENTs (accepted or not). */
  students: MatchStudent[];
  /** The classroom pairing of each LMS user key (cleared pairings left out). */
  pairing: Map<string, string>;
  /** The LMS user key each user launched with in this course (course identities). */
  courseKeyOf: Map<string, string>;
  lmsOnly: boolean;
}

export interface MatchResult {
  match: LtiRosterMatch;
  matchedUserId: string | null;
  proposedUserId: string | null;
  candidateUserIds: string[];
  flagged: boolean;
  /** A conflict that sets staff's match aside: it keeps staff's confirmation and stays until staff act. */
  held: boolean;
}

/**
 * Each row's match, by the rules in the module comment. Pure: the course sync
 * reads its inputs and writes what this answers.
 */
export function matchRows(input: MatchInput): MatchResult[] {
  const students = new Map(input.students.map(s => [s.id, s]));
  const byEmail = new Map<string, string>();
  const byName = new Map<string, string[]>();
  for (const s of input.students) {
    if (s.email) byEmail.set(s.email.toLowerCase(), s.id);
    const words = nameWords(s.name);
    if (words) byName.set(words, [...(byName.get(words) ?? []), s.id]);
  }
  const none = (): MatchResult => ({
    match: 'none',
    matchedUserId: null,
    proposedUserId: null,
    candidateUserIds: [],
    flagged: false,
    held: false,
  });
  const conflict = (ids: string[], held = false): MatchResult => ({
    ...none(),
    match: 'conflict',
    candidateUserIds: [...new Set(ids)],
    held,
  });

  const results = input.rows.map((row): MatchResult => {
    const paired = input.pairing.get(row.userKey);
    // A launch proves who the LMS user is: its pair is automatic, and beats
    // staff's match of the row.
    if (paired) {
      const student = students.get(paired);
      if (input.lmsOnly && student?.launchOnly) {
        // Staff picked the account the LMS user opened the class as: it stands.
        if (row.confirmedUserId === paired) {
          return { ...none(), match: 'confirmed', matchedUserId: paired };
        }
        const others = new Set<string>();
        const byMail = row.email ? byEmail.get(row.email.toLowerCase()) : undefined;
        if (byMail && byMail !== paired && !students.get(byMail)?.launchOnly) others.add(byMail);
        for (const id of byName.get(nameWords(row.name)) ?? []) {
          if (id !== paired && !students.get(id)?.launchOnly) others.add(id);
        }
        if (others.size > 0) return conflict([paired, ...others]);
      }
      return { ...none(), match: 'launch', matchedUserId: paired };
    }
    // Staff's match stands while its user is a STUDENT here who launched in
    // this course as no other LMS user; otherwise it is set aside (held).
    if (row.confirmedUserId) {
      const launchedAs = input.courseKeyOf.get(row.confirmedUserId);
      const elsewhere = launchedAs !== undefined && launchedAs !== row.userKey;
      if (students.has(row.confirmedUserId) && !elsewhere) {
        return { ...none(), match: 'confirmed', matchedUserId: row.confirmedUserId };
      }
      return conflict([row.confirmedUserId], true);
    }
    if (row.heldCandidateIds && row.heldCandidateIds.length > 0) {
      return conflict(row.heldCandidateIds, true);
    }
    const holder = row.email ? byEmail.get(row.email.toLowerCase()) : undefined;
    const student = holder ? students.get(holder) : undefined;
    if (!student || !student.emailVerified || student.launchOnly) return none();
    if (!namesAgree(row.name, student.name)) return conflict([student.id]);
    const launchedAs = input.courseKeyOf.get(student.id);
    return {
      ...none(),
      match: 'proposed',
      proposedUserId: student.id,
      flagged: launchedAs !== undefined && launchedAs !== row.userKey,
    };
  });

  // One row per student. A student a launch matched is matched by no other
  // row: staff's match of them elsewhere is set aside (held), and they are
  // proposed for no other row. A student two rows would propose is proposed
  // for neither.
  const launched = new Set(
    results.filter(r => r.match === 'launch' && r.matchedUserId).map(r => r.matchedUserId!)
  );
  const matched = new Set(results.filter(r => r.matchedUserId).map(r => r.matchedUserId!));
  const proposed = new Map<string, number>();
  results.forEach(r => {
    if (r.proposedUserId) {
      proposed.set(r.proposedUserId, (proposed.get(r.proposedUserId) ?? 0) + 1);
    }
  });
  return results.map(r => {
    if (r.match === 'confirmed' && r.matchedUserId && launched.has(r.matchedUserId)) {
      return conflict([r.matchedUserId], true);
    }
    if (r.match === 'proposed' && r.proposedUserId) {
      if (matched.has(r.proposedUserId) || (proposed.get(r.proposedUserId) ?? 0) > 1) {
        return conflict([r.proposedUserId]);
      }
    }
    return r;
  });
}

// ─── The course sync ──────────────────────────────────────────────────────────

export type CourseSyncError =
  | 'no_roster_endpoint'
  | 'no_lineitems_endpoint'
  | 'refused'
  | 'unreachable'
  | 'no_tool_key'
  | 'roster_write_failed';

type SyncSkip = 'not_found' | NonNullable<ReturnType<typeof courseSyncRefusal>>;

export interface CourseSyncReport {
  /** Why the link was not synced at all, or its run stopped before the roster was stored. */
  skipped?: SyncSkip;
  /** What stopped part of the run (stored on the link for the screen). */
  error: CourseSyncError | null;
  roster: {
    read: number;
    added: number;
    updated: number;
    dropped: number;
    deleted: number;
  };
  complete: boolean;
  columnsMade: number;
  /** Removed columns the LMS answered for again (restored there), sent to again. */
  columnsRestored: number;
  targetsMade: number;
  targetsDeleted: number;
  /** Pairs whose new target the caller queues. */
  pairs: GradePair[];
}

/** Test seams of a course sync: called between its steps' reads and writes. */
export interface CourseSyncSeams {
  /** After the column targets' read, before their write (under the roster lock). */
  afterTargetRead?: () => Promise<void>;
  /** After the roster write committed, before the columns. */
  afterRoster?: () => Promise<void>;
  /** How many removed columns a run reads again (`GONE_RECHECKS_PER_RUN`). */
  goneRecheckLimit?: number;
  /** How long the run calls the LMS (`COURSE_SYNC_LMS_BUDGET_MS`), on `now`'s clock. */
  lmsBudgetMs?: number;
}

export interface CourseSyncDeps {
  db?: Db;
  now?: () => Date;
  agsSeams?: AgsFetchSeams;
  /**
   * A retried run: also queue every column target of the link nothing was
   * sent to yet, so the pairs an earlier attempt made (and lost before they
   * were queued) are queued.
   */
  requeueUnsent?: boolean;
  __testOnly?: CourseSyncSeams;
}

/** How long the column targets' write may hold its transaction. */
const TARGETS_WRITE_TIMEOUT_MS = 30_000;

/** An `AgsError` as the fixed code the screen shows; anything else is thrown on. */
function syncErrorOf(error: unknown): CourseSyncError {
  if (error instanceof AgsError) {
    if (error.code === 'no_tool_key') return 'no_tool_key';
    return error.retry ? 'unreachable' : 'refused';
  }
  throw error;
}

/**
 * One course sync of `linkId` (the module comment says what it does). Never
 * throws for an LMS's answer: what stopped it is the report's `error`, also
 * stored on the link (a roster write the database refused too, reported). The
 * caller queues `pairs`. A link deleted while the run is under way ends it
 * as `not_found`. The run's system row is written for what committed, even
 * when a later step throws.
 */
export async function syncCourseLink(
  linkId: string,
  deps: CourseSyncDeps = {}
): Promise<CourseSyncReport> {
  const db = deps.db ?? getPrisma();
  const now = deps.now ?? (() => new Date());
  const report: CourseSyncReport = {
    error: null,
    roster: { read: 0, added: 0, updated: 0, dropped: 0, deleted: 0 },
    complete: false,
    columnsMade: 0,
    columnsRestored: 0,
    targetsMade: 0,
    targetsDeleted: 0,
    pairs: [],
  };
  const link = await db.ltiCourseLink.findUnique({
    where: { id: linkId },
    include: LINK_INCLUDE,
  });
  if (!link) return { ...report, skipped: 'not_found' };
  const refusal = courseSyncRefusal(link);
  if (refusal) return { ...report, skipped: refusal };

  // Each endpoint is called on its own origin (`lmsCallOrigin`).
  const rosterOrigin = lmsCallOrigin(link.nrps_memberships_url, link.install, link.platform);
  const origin = lmsCallOrigin(link.ags_lineitems_url, link.install, link.platform);
  const install = {
    id: link.install.id,
    client_id: link.install.client_id,
    token_url: link.install.token_url ?? link.platform.token_url,
    stamp: platformStamp(link.platform),
  };
  const seams = deps.agsSeams ? { __testOnly: deps.agsSeams } : {};
  const lmsUntil = now().getTime() + (deps.__testOnly?.lmsBudgetMs ?? COURSE_SYNC_LMS_BUDGET_MS);
  const outOfTime = () => now().getTime() >= lmsUntil;

  try {
    // 1. The roster.
    let rosterRead = false;
    if (!link.nrps_memberships_url || !rosterOrigin) {
      report.error = 'no_roster_endpoint';
    } else {
      let read: Awaited<ReturnType<typeof readMemberships>> | null = null;
      try {
        read = await readMemberships(
          {
            install,
            apiOrigin: rosterOrigin,
            membershipsUrl: link.nrps_memberships_url,
          },
          { now: now(), outOfTime, ...seams }
        );
      } catch (error) {
        report.error = syncErrorOf(error);
      }
      if (read) {
        const learners = read.members.filter(m => {
          const roles = readRoles(m.roles);
          return isLearnerLaunch(roles) && !roles.testUser;
        });
        // A complete read with no active learner drops no one: a concluded
        // or emptied course (its enrolments gone or listed Inactive) never
        // takes the whole roster with it.
        report.complete = read.complete && learners.some(m => m.active);
        report.roster.read = learners.length;
        try {
          const written = await writeRoster(db, link, learners, report.complete, now());
          if ('refusal' in written) {
            report.complete = false;
            return { ...report, skipped: written.refusal };
          }
          Object.assign(report.roster, written);
          rosterRead = report.complete;
        } catch (error) {
          reportError(error, {
            surface: 'lti.course_sync',
            tags: { course_link_id: link.id, step: 'roster' },
          });
          report.error = 'roster_write_failed';
          // Nothing of this read was written: it decided nothing.
          report.complete = false;
        }
      }
    }
    await deps.__testOnly?.afterRoster?.();

    // 2. Columns, while gradebook sync is on: the removed ones read again,
    // then the missing ones made (the switch read again before each).
    let restored: string[] = [];
    if (link.gradebook_sync && (await syncStands(db, link.id)).columns) {
      if (!link.ags_lineitems_url || !origin) {
        report.error ??= 'no_lineitems_endpoint';
      } else {
        restored = await recheckGoneColumns(db, link, install, seams, {
          limit: deps.__testOnly?.goneRecheckLimit ?? GONE_RECHECKS_PER_RUN,
          now,
          outOfTime,
        });
        report.columnsRestored = restored.length;
        try {
          await makeColumns(db, link, install, origin, seams, report, { now, outOfTime });
        } catch (error) {
          report.error ??= syncErrorOf(error);
        }
      }
    }

    // 3. The column targets, under the roster lock (as every other writer).
    const targets = await db.$transaction(
      async (tx: Tx) => {
        await lockRoster(tx, link.id);
        return syncColumnTargets(tx, link.id, {
          afterRead: deps.__testOnly?.afterTargetRead,
        });
      },
      { timeout: TARGETS_WRITE_TIMEOUT_MS, maxWait: TARGETS_WRITE_TIMEOUT_MS }
    );
    report.targetsMade = targets.made;
    report.targetsDeleted = targets.deleted;
    report.pairs = mergePairs(
      targets.pairs,
      // A retry: the targets nothing was sent to yet, while gradebook sync is on.
      deps.requeueUnsent
        ? await columnPairs(db, {
            course_link_id: link.id,
            last_sent_at: null,
            course_link: { gradebook_sync: true },
          })
        : [],
      restored.length > 0 ? await columnPairs(db, { column_id: { in: restored } }) : []
    );

    // The last complete pull, only when this one was complete and nothing failed.
    await db.ltiCourseLink.update({
      where: { id: link.id },
      data: {
        roster_sync_error: report.error,
        ...(rosterRead && report.error === null ? { roster_synced_at: now() } : {}),
      },
    });
  } catch (error) {
    // The course link deleted meanwhile (an unlink) took the rows this run was
    // writing with it: nothing is left to sync.
    if (await db.ltiCourseLink.findUnique({ where: { id: link.id }, select: { id: true } })) {
      throw error;
    }
    return { ...report, skipped: 'not_found', pairs: [] };
  } finally {
    await recordCourseSync(link, report);
  }
  return report;
}

/** The run's system row, for what it changed (counts only); none when it changed nothing. */
async function recordCourseSync(
  link: { id: string; classroom_id: string },
  report: CourseSyncReport
) {
  const changed =
    report.roster.added +
    report.roster.updated +
    report.roster.dropped +
    report.roster.deleted +
    report.columnsMade +
    report.columnsRestored +
    report.targetsMade +
    report.targetsDeleted;
  if (changed === 0) return;
  await recordSystem({
    classroomId: link.classroom_id,
    action: 'UPDATE',
    resourceType: 'LTI_ROSTER',
    resourceId: link.id,
    source: LTI_COURSE_SYNC_TASK_ID,
    data: {
      course_link_id: link.id,
      ...report.roster,
      complete: report.complete,
      columns_made: report.columnsMade,
      columns_restored: report.columnsRestored,
      targets_made: report.targetsMade,
      targets_deleted: report.targetsDeleted,
    },
  });
}

/** Each pair once. */
function mergePairs(...lists: GradePair[][]): GradePair[] {
  const pairs = new Map<string, GradePair>();
  for (const pair of lists.flat()) {
    const key =
      'assignmentId' in pair
        ? `a:${pair.assignmentId}:${pair.userId}`
        : `p:${pair.pageId}:${pair.userId}`;
    pairs.set(key, pair);
  }
  return [...pairs.values()];
}

/** The pairs of the column targets `where` picks. */
async function columnPairs(db: Db, where: Prisma.LtiGradeTargetWhereInput): Promise<GradePair[]> {
  const rows = await db.ltiGradeTarget.findMany({
    // Both filters hold: the caller's (which may name `column_id` itself) and
    // the column-target shape.
    where: { AND: [where, { column_id: { not: null }, assignment_id: { not: null } }] },
    select: { assignment_id: true, user_id: true },
  });
  return mergePairs(rows.map(r => ({ assignmentId: r.assignment_id!, userId: r.user_id })));
}

/**
 * Reads again the line items of the link's removed columns (`gone_at`), at
 * most `limit`, the longest unread first. One the LMS answers again (Canvas:
 * the assignment restored, its line item keeps its id) is restored: `gone_at`
 * cleared and its targets' refusals dropped (the removed column's 404s), so
 * they are sent to again. One still gone gets a new `gone_at`, moving it to
 * the back. A read that fails otherwise moves that column to the back too
 * (one column the LMS keeps refusing never holds the others up) and ends
 * the rechecks for this run; a failed write (that move, a still-gone mark or
 * a restore) ends them too, and the course sync goes on. Each line item is
 * read on its own origin (`lmsCallOrigin`), as passback posts to it; one that
 * answers none is not read, and moves to the back. The link is read again
 * before each (`syncStands`), as before each column made. Answers the ids
 * restored, those before a failed write included.
 */
async function recheckGoneColumns(
  db: Db,
  link: Pick<LinkRow, 'id' | 'install' | 'platform'>,
  install: { id: string; client_id: string; token_url: string; stamp: number },
  seams: { __testOnly?: AgsFetchSeams },
  { limit, now, outOfTime }: { limit: number; now: () => Date; outOfTime: () => boolean }
): Promise<string[]> {
  const linkId = link.id;
  const gone = await db.ltiGradeColumn.findMany({
    where: { course_link_id: linkId, gone_at: { not: null } },
    orderBy: [{ gone_at: 'asc' }, { id: 'asc' }],
    take: limit,
    select: { id: true, lineitem_url: true },
  });
  const restored: string[] = [];
  for (const column of gone) {
    if (outOfTime() || !(await syncStands(db, linkId)).columns) break;
    const where = { id: column.id, lineitem_url: column.lineitem_url, gone_at: { not: null } };
    const origin = lmsCallOrigin(column.lineitem_url, link.install, link.platform);
    if (!origin) {
      try {
        await db.ltiGradeColumn.updateMany({ where, data: { gone_at: now() } });
      } catch (error) {
        reportError(error, {
          surface: 'lti.course_sync',
          tags: { course_link_id: linkId, step: 'recheck' },
        });
        break;
      }
      continue;
    }
    let exists: boolean;
    try {
      // Gradebook sync's own scope: it holds it already for its columns.
      exists = await lineItemExists(
        { install, apiOrigin: origin, lineitemUrl: column.lineitem_url },
        { now: now(), db, scope: AGS_LINEITEM_SCOPE, ...seams }
      );
    } catch {
      try {
        await db.ltiGradeColumn.updateMany({ where, data: { gone_at: now() } });
      } catch (error) {
        reportError(error, {
          surface: 'lti.course_sync',
          tags: { course_link_id: linkId, step: 'recheck' },
        });
      }
      break;
    }
    try {
      if (!exists) {
        await db.ltiGradeColumn.updateMany({ where, data: { gone_at: now() } });
        continue;
      }
      const back = await db.$transaction(async (tx: Tx) => {
        const { count } = await tx.ltiGradeColumn.updateMany({ where, data: { gone_at: null } });
        if (count === 0) return false;
        await tx.ltiGradeTarget.updateMany({
          where: { column_id: column.id },
          data: { refused_score: null, refused_at: null, refused_reason: null },
        });
        return true;
      });
      if (back) restored.push(column.id);
    } catch (error) {
      // The columns restored so far are answered (counted and queued); the
      // rest wait for the next run.
      reportError(error, {
        surface: 'lti.course_sync',
        tags: { course_link_id: linkId, step: 'recheck' },
      });
      break;
    }
  }
  return restored;
}

type RosterCounts = Omit<CourseSyncReport['roster'], 'read'>;

/**
 * Writes a pull: each learner's row (added or refreshed), every row's match,
 * and, from a complete read only, drops. Under the per-link lock, in one
 * transaction. Answers its counts once that transaction committed (a
 * rolled-back write counts nothing), or why the link no longer syncs, with
 * nothing written.
 */
async function writeRoster(
  db: Db,
  link: LinkRow,
  learners: RosterEntry[],
  complete: boolean,
  at: Date
): Promise<RosterCounts | { refusal: SyncSkip }> {
  const keyOf = (lmsUserId: string) =>
    ltiUserKey(link.platform, lmsUserId, link.platform.multi_tenant ? link.tenant : null);
  const pulled = new Map(learners.map(m => [keyOf(m.lmsUserId), m]));
  const classroomId = link.classroom_id;

  return db.$transaction(
    async (tx: Tx) => {
      const counts: RosterCounts = { added: 0, updated: 0, dropped: 0, deleted: 0 };
      await lockRoster(tx, link.id);
      const { refusal } = await syncStands(tx, link.id);
      if (refusal) return { refusal };
      const existing = await tx.ltiRosterMember.findMany({
        where: { course_link_id: link.id },
      });
      const existingByKey = new Map(existing.map(r => [r.user_key, r]));

      // Drops first, from a complete read: who is no longer an active learner.
      const dropped = new Set<string>();
      if (complete) {
        for (const row of existing) {
          const entry = pulled.get(row.user_key);
          if (!entry || !entry.active) dropped.add(row.user_key);
        }
      }
      const studentRows = await tx.classroomMembership.findMany({
        where: { classroom_id: classroomId, role: 'STUDENT' },
        select: {
          user_id: true,
          user: {
            select: {
              name: true,
              email: true,
              emailVerified: true,
              lti_created_at: true,
            },
          },
        },
      });
      const studentIds = new Set(studentRows.map(s => s.user_id));
      // A dropped row with no student to propose for removal goes, with its
      // column targets (the scores already sent stay in the LMS).
      const gone = existing.filter(
        r =>
          dropped.has(r.user_key) &&
          (!r.matched_user_id ||
            !studentIds.has(r.matched_user_id) ||
            !['launch', 'confirmed'].includes(r.match))
      );
      if (gone.length > 0) {
        await tx.ltiGradeTarget.deleteMany({
          where: {
            course_link_id: link.id,
            column_id: { not: null },
            user_key: { in: gone.map(r => r.user_key) },
          },
        });
        await tx.ltiRosterMember.deleteMany({
          where: { id: { in: gone.map(r => r.id) } },
        });
        counts.deleted = gone.length;
      }
      const goneKeys = new Set(gone.map(r => r.user_key));

      const keys = [...new Set([...existing.map(r => r.user_key), ...pulled.keys()])].filter(
        key => !goneKeys.has(key)
      );
      const [pairings, courseIdentities] = await Promise.all([
        tx.ltiClassroomIdentity.findMany({
          where: {
            classroom_id: classroomId,
            user_key: { in: keys },
            user_id: { not: null },
          },
          select: { user_key: true, user_id: true },
        }),
        tx.ltiCourseIdentity.findMany({
          where: { course_link_id: link.id },
          select: { user_id: true, user_key: true },
        }),
      ]);
      const rows = keys.map(key => {
        const entry = pulled.get(key);
        const row = existingByKey.get(key);
        return {
          userKey: key,
          name: entry?.name ?? row?.name ?? null,
          email: entry ? entry.email : (row?.email ?? null),
          confirmedUserId: row?.match === 'confirmed' ? row.matched_user_id : null,
          // A conflict that set staff's match aside keeps staff's confirmation.
          heldCandidateIds:
            row?.match === 'conflict' && row.confirmed_at ? row.candidate_user_ids : null,
        };
      });
      const results = matchRows({
        rows,
        students: studentRows.map(s => ({
          id: s.user_id,
          name: s.user.name,
          email: s.user.email,
          emailVerified: s.user.emailVerified,
          launchOnly: s.user.lti_created_at !== null,
        })),
        pairing: new Map(pairings.map(p => [p.user_key, p.user_id!])),
        courseKeyOf: new Map(courseIdentities.map(c => [c.user_id, c.user_key])),
        lmsOnly: link.classroom.lti_learner_accounts !== 'classmoji',
      });

      // Clear the matches that move first, so the unique (link, matched user)
      // never sees two rows on one student mid-write.
      const moving = rows
        .map((row, i) => ({
          row,
          result: results[i]!,
          before: existingByKey.get(row.userKey),
        }))
        .filter(({ result, before }) => before && before.matched_user_id !== result.matchedUserId);
      if (moving.length > 0) {
        await tx.ltiRosterMember.updateMany({
          where: { id: { in: moving.map(m => m.before!.id) } },
          data: { matched_user_id: null },
        });
      }

      const creates: Prisma.LtiRosterMemberCreateManyInput[] = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        const result = results[i]!;
        const entry = pulled.get(row.userKey);
        const before = existingByKey.get(row.userKey);
        const matched = result.match === 'launch' || result.match === 'confirmed';
        const keepsConfirmation = result.match === 'confirmed' || result.held;
        const fields = {
          match: result.match,
          matched_user_id: result.matchedUserId,
          proposed_user_id: result.proposedUserId,
          candidate_user_ids: result.candidateUserIds,
          proposal_flagged: result.flagged,
          // The LMS email is kept only while unmatched.
          email: matched ? null : row.email,
          // Staff's confirmation goes with their match, unless a held conflict sets it aside.
          ...(keepsConfirmation ? {} : { confirmed_by: null, confirmed_at: null }),
          ...(entry
            ? {
                name: entry.name,
                roles: entry.roles,
                lms_user_id: entry.lmsUserId,
              }
            : {}),
          ...(complete
            ? {
                dropped_at: dropped.has(row.userKey) ? (before?.dropped_at ?? at) : null,
              }
            : {}),
        };
        if (!before) {
          // A learner first seen inactive is not kept.
          if (!entry || !entry.active) continue;
          creates.push({
            ...fields,
            course_link_id: link.id,
            user_key: row.userKey,
            lms_user_id: entry.lmsUserId,
          });
          continue;
        }
        const changed =
          before.match !== fields.match ||
          before.matched_user_id !== fields.matched_user_id ||
          before.proposed_user_id !== fields.proposed_user_id ||
          before.proposal_flagged !== fields.proposal_flagged ||
          before.email !== fields.email ||
          ('confirmed_by' in fields && before.confirmed_by !== null) ||
          before.candidate_user_ids.join(',') !== fields.candidate_user_ids.join(',') ||
          (entry &&
            (before.name !== entry.name ||
              before.lms_user_id !== entry.lmsUserId ||
              before.roles.join(',') !== entry.roles.join(','))) ||
          ('dropped_at' in fields &&
            (before.dropped_at?.getTime() ?? null) !== (fields.dropped_at?.getTime() ?? null));
        if (!changed) continue;
        if (!before.dropped_at && 'dropped_at' in fields && fields.dropped_at) counts.dropped++;
        await tx.ltiRosterMember.update({
          where: { id: before.id },
          data: fields,
        });
        counts.updated++;
      }
      if (creates.length > 0) {
        counts.added = (await tx.ltiRosterMember.createMany({ data: creates })).count;
      }
      return counts;
    },
    { timeout: ROSTER_WRITE_TIMEOUT_MS, maxWait: ROSTER_WRITE_TIMEOUT_MS }
  );
}

/**
 * The assignments a column is made for on `link`, oldest first: the
 * classroom's REPO, QUIZ and SUBMISSION assignments students may see (open or scheduled,
 * `openToStudents` / `scheduledForStudents`: a REPO's repository published
 * too, a QUIZ only where the class shows quizzes) and not placed in the
 * course as an LMS item: no launch target on this link, or one whose line
 * item the LMS removed (refused `gone`), whose students the column then
 * serves. `withoutColumn`:
 * only those with no column on the link yet; `assignmentIds`: only those.
 */
async function columnAssignments(
  db: Db | Tx,
  link: { id: string; classroom_id: string },
  { withoutColumn, assignmentIds }: { withoutColumn: boolean; assignmentIds?: string[] }
) {
  const candidates = await db.assignment.findMany({
    where: {
      module: { classroom_id: link.classroom_id },
      is_published: true,
      type: { in: ['REPO', 'QUIZ', 'SUBMISSION'] },
      ...(assignmentIds ? { id: { in: assignmentIds } } : {}),
      ...(withoutColumn ? { lti_grade_columns: { none: { course_link_id: link.id } } } : {}),
      OR: [
        {
          lti_grade_targets: { none: { course_link_id: link.id, resource_link_id: { not: null } } },
        },
        {
          lti_grade_targets: {
            some: {
              course_link_id: link.id,
              resource_link_id: { not: null },
              refused_reason: 'gone',
            },
          },
        },
      ],
    },
    select: {
      id: true,
      title: true,
      type: true,
      is_published: true,
      release_at: true,
      repository: { select: { is_published: true } },
    },
    orderBy: { created_at: 'asc' },
  });
  if (candidates.length === 0) return [];
  const at = new Date();
  const context = {
    quizzesVisible: candidates.some(a => a.type === 'QUIZ')
      ? await classroomQuizzesVisible(link.classroom_id)
      : false,
  };
  return candidates.filter(
    a => openToStudents(a, at, context) || scheduledForStudents(a, at, context)
  );
}

/**
 * Makes the missing columns: one for each assignment `columnAssignments`
 * names with no column on this link (the passback's own visibility check).
 * Adopts the LMS's line item with the assignment's id and
 * `COLUMN_TAG` before making one. The link is read again (`syncStands`) under
 * the roster lock before each, so a run stops making columns once gradebook
 * sync, the link, its install or its platform is turned off; a column the LMS is making as it goes off is stored (it is in the
 * LMS), and gets no target (`syncColumnTargets` reads the switch again).
 * Counts each into `report` as it is made, so a run stopped part way still
 * records them. An assignment whose column the LMS refuses (or whose only
 * matching line item is off the origin called) is skipped, the run's error set
 * to `refused`, and the next one tried, up to `COLUMN_REFUSALS_PER_RUN`
 * refusals; any other failure (unreachable, no tool key, a line items
 * address refused) ends it at once. Each day's runs start one assignment
 * further down the list (and wrap), so assignments the LMS refuses for good
 * fall behind the ones after them from one day to the next (no refusal is
 * remembered). Stops at the run's LMS budget (`outOfTime`).
 */
async function makeColumns(
  db: Db,
  link: LinkRow,
  install: { id: string; client_id: string; token_url: string; stamp: number },
  origin: string,
  seams: { __testOnly?: AgsFetchSeams },
  report: CourseSyncReport,
  { now, outOfTime }: { now: () => Date; outOfTime: () => boolean }
): Promise<void> {
  const missing = await columnAssignments(db, link, { withoutColumn: true });
  const start = missing.length > 0 ? Math.floor(now().getTime() / DAY_MS) % missing.length : 0;
  const assignments = [...missing.slice(start), ...missing.slice(0, start)].slice(
    0,
    COLUMNS_PER_RUN
  );
  let refusals = 0;
  for (const assignment of assignments) {
    if (outOfTime()) return;
    const on = await db.$transaction(async (tx: Tx) => {
      await lockRoster(tx, link.id);
      return (await syncStands(tx, link.id)).columns;
    });
    if (!on) return;
    const ids = {
      install,
      apiOrigin: origin,
      lineitemsUrl: link.ags_lineitems_url!,
      resourceId: assignment.id,
      tag: COLUMN_TAG,
    };
    let lineitem: string;
    try {
      lineitem =
        (await findLineItem(ids, seams)) ??
        (await createLineItem({ ...ids, label: assignment.title }, seams));
    } catch (error) {
      // A failure of the link itself (unreachable, no tool key, its line
      // items address refused) ends the column making; a refusal of this
      // one assignment's column skips it.
      const linkWide = error instanceof AgsError && LINK_WIDE_COLUMN_ERRORS.has(error.code);
      if (!(error instanceof AgsError) || error.retry || linkWide) throw error;
      report.error ??= 'refused';
      refusals += 1;
      if (refusals >= COLUMN_REFUSALS_PER_RUN) return;
      continue;
    }
    const { count } = await db.ltiGradeColumn.createMany({
      data: [
        {
          course_link_id: link.id,
          assignment_id: assignment.id,
          lineitem_url: lineitem,
        },
      ],
      skipDuplicates: true,
    });
    report.columnsMade += count;
  }
}

/**
 * Brings the link's column targets in line with its columns and roster: one
 * per column and matched, not dropped row whose student is an accepted
 * STUDENT of the classroom, unless that student has a launch target for the
 * assignment on this link. A target whose student, LMS user or line item
 * changed is made again (nothing sent), except on a column the LMS no longer
 * has (`gone_at`), which keeps its targets and gets no new one. While
 * gradebook sync is off, or the link, its install or its platform is off or
 * not approved, it makes none and keeps the ones still wanted (every run
 * skips them), so turning it on again keeps what each was sent and refused. Answers the
 * pairs of the targets it made. Callers hold the link's roster lock.
 */
export async function syncColumnTargets(
  db: Db | Tx,
  linkId: string,
  { afterRead }: { afterRead?: () => Promise<void> } = {}
): Promise<{ made: number; deleted: number; pairs: GradePair[] }> {
  const link = await db.ltiCourseLink.findUnique({
    where: { id: linkId },
    include: LINK_INCLUDE,
  });
  if (!link) return { made: 0, deleted: 0, pairs: [] };
  const existing = await db.ltiGradeTarget.findMany({
    where: { course_link_id: link.id, column_id: { not: null } },
    select: {
      id: true,
      column_id: true,
      user_key: true,
      user_id: true,
      lms_user_id: true,
      lineitem_url: true,
    },
  });
  type Want = {
    column_id: string;
    user_key: string;
    user_id: string;
    lms_user_id: string;
    lineitem_url: string;
    assignment_id: string;
  };
  const want = new Map<string, Want>();
  const [columns, members, launched] = await Promise.all([
    db.ltiGradeColumn.findMany({
      where: { course_link_id: link.id },
      select: { id: true, assignment_id: true, lineitem_url: true, gone_at: true },
    }),
    db.ltiRosterMember.findMany({
      where: {
        course_link_id: link.id,
        match: { in: ['launch', 'confirmed'] },
        matched_user_id: { not: null },
        dropped_at: null,
      },
      select: { user_key: true, lms_user_id: true, matched_user_id: true },
    }),
    db.ltiGradeTarget.findMany({
      where: {
        course_link_id: link.id,
        resource_link_id: { not: null },
        assignment_id: { not: null },
      },
      select: { assignment_id: true, user_id: true, refused_reason: true },
    }),
  ]);
  const accepted = new Set(
    (
      await db.classroomMembership.findMany({
        where: {
          classroom_id: link.classroom_id,
          role: 'STUDENT',
          has_accepted_invite: true,
          user_id: { in: members.map(m => m.matched_user_id!) },
        },
        select: { user_id: true },
      })
    ).map(m => m.user_id)
  );
  await afterRead?.();
  // A launch target whose line item is gone places nothing: the column takes over.
  const placed = new Set(
    launched.filter(t => t.refused_reason !== 'gone').map(t => `${t.assignment_id}:${t.user_id}`)
  );
  for (const column of columns) {
    for (const member of members) {
      const userId = member.matched_user_id!;
      if (!accepted.has(userId) || placed.has(`${column.assignment_id}:${userId}`)) continue;
      want.set(`${column.id}:${member.user_key}`, {
        column_id: column.id,
        user_key: member.user_key,
        user_id: userId,
        lms_user_id: member.lms_user_id,
        lineitem_url: column.lineitem_url,
        assignment_id: column.assignment_id,
      });
    }
  }
  const stale = existing.filter(t => {
    const w = want.get(`${t.column_id}:${t.user_key}`);
    return (
      !w ||
      w.user_id !== t.user_id ||
      w.lms_user_id !== t.lms_user_id ||
      w.lineitem_url !== t.lineitem_url
    );
  });
  if (stale.length > 0) {
    await db.ltiGradeTarget.deleteMany({
      where: { id: { in: stale.map(t => t.id) } },
    });
  }
  if (!link.gradebook_sync || !linkSetUp(link)) {
    return { made: 0, deleted: stale.length, pairs: [] };
  }
  const kept = new Set(
    existing.filter(t => !stale.includes(t)).map(t => `${t.column_id}:${t.user_key}`)
  );
  // A column the LMS no longer has keeps its targets and gets no new one.
  const gone = new Set(columns.filter(col => col.gone_at).map(col => col.id));
  const toMake = [...want.entries()]
    .filter(([key, w]) => !kept.has(key) && !gone.has(w.column_id))
    .map(([, w]) => w);
  let made = 0;
  if (toMake.length > 0) {
    made = (
      await db.ltiGradeTarget.createMany({
        data: toMake.map(w => ({ ...w, course_link_id: link.id })),
        skipDuplicates: true,
      })
    ).count;
  }
  return {
    made,
    deleted: stale.length,
    pairs: mergePairs(toMake.map(w => ({ assignmentId: w.assignment_id, userId: w.user_id }))),
  };
}

/** Queues each pair's sync (a request path's few pairs; the task batches its own). Never throws. */
async function queuePairs(pairs: GradePair[]) {
  const byAssignment = new Map<string, string[]>();
  for (const pair of pairs) {
    if (!('assignmentId' in pair)) continue;
    byAssignment.set(pair.assignmentId, [
      ...(byAssignment.get(pair.assignmentId) ?? []),
      pair.userId,
    ]);
  }
  await Promise.all(
    [...byAssignment].map(([assignmentId, userIds]) => queueGradeSync({ assignmentId, userIds }))
  );
}

// ─── Staff: a match ───────────────────────────────────────────────────────────

/** One roster row of this classroom, or a refusal answered as missing. */
async function memberInClassroom(db: Db | Tx, memberId: string, classroomId: string) {
  const row = await db.ltiRosterMember.findUnique({
    where: { id: memberId },
    include: { course_link: { select: { id: true, classroom_id: true } } },
  });
  if (!row) return refuse('not_found');
  if (row.course_link.classroom_id !== classroomId) return refuse('not_found', true);
  return row;
}

export type MatchChange =
  | { kind: 'confirm' }
  | { kind: 'pick'; userId: string }
  | { kind: 'unmatch' };

/**
 * Staff's match of one roster row: confirm its proposal, pick a STUDENT of
 * the classroom (a conflict's candidate or any other), or undo staff's match
 * (a confirmed one, or one a conflict set aside). A launch's match is not
 * changed here (undo the LMS link instead). Refused (`self`), before any other
 * check of the change, when the row names the caller (the student staff's
 * match names, the one it proposes, any of a conflict's candidates) or the
 * change picks them, whatever other role they hold. A row that names no one
 * is anyone's on the teaching team to match. A key a removal blocked for a
 * student no row here names for it any more is freed (`freeUnmatchedKeyInTx`). The audit row
 * names the student after, else before. The row's column targets follow at
 * once (made, and queued, or deleted); the scores already sent stay in the
 * LMS. Audited for `actor` (`LTI_ROSTER` UPDATE on the student, ids only, and
 * `key_blocks_cleared` when it freed one).
 */
export async function matchRosterMember(
  {
    classroomId,
    memberId,
    change,
    callerId,
    actor,
  }: {
    classroomId: string;
    memberId: string;
    change: MatchChange;
    /** The signed-in person asking (under View as, the person viewed). */
    callerId: string;
    actor: AuditActor | null;
  },
  db: Db = getPrisma()
) {
  const outcome = await db.$transaction(async (tx: Tx) => {
    const first = await memberInClassroom(tx, memberId, classroomId);
    // The key's lock, then the roster's: the order a removal and an undo take.
    await lockClassroomUserKey(tx, classroomId, first.user_key);
    await lockRoster(tx, first.course_link_id);
    const row = await memberInClassroom(tx, memberId, classroomId);
    if (row.match === 'launch') return refuse('launch_match');
    if (
      callerId === row.matched_user_id ||
      callerId === row.proposed_user_id ||
      row.candidate_user_ids.includes(callerId)
    ) {
      return refuse('self');
    }
    const userId =
      change.kind === 'unmatch'
        ? null
        : change.kind === 'confirm'
          ? row.proposed_user_id
          : change.userId;
    if (change.kind === 'confirm' && (row.match !== 'proposed' || !userId)) {
      return refuse('not_proposed');
    }
    // Staff's match on the row: the student it matches, or the one a held
    // conflict set aside (its one candidate, kept with staff's confirmation).
    const held = row.match === 'conflict' && !!row.confirmed_at;
    const before = held ? (row.candidate_user_ids[0] ?? null) : row.matched_user_id;
    if (callerId === userId) return refuse('self');
    if (userId) {
      const student = await tx.classroomMembership.findFirst({
        where: { classroom_id: classroomId, user_id: userId, role: 'STUDENT' },
        select: { id: true },
      });
      if (!student) return refuse('not_a_student');
      // The LMS user opened the class as an account (the classroom pairing of
      // the row's key: a launch-only account in an LMS-only classroom, the
      // one case where such a row is not a launch match): only that account.
      const paired = await tx.ltiClassroomIdentity.findFirst({
        where: { classroom_id: classroomId, user_key: row.user_key, user_id: { not: null } },
        select: {
          user_id: true,
          user: {
            select: {
              name: true,
              classroom_memberships: {
                where: { classroom_id: classroomId },
                select: { id: true },
                take: 1,
              },
            },
          },
        },
      });
      if (paired && paired.user_id !== userId) {
        // Named only while that account is a member of this classroom (people
        // are named only then); otherwise the sentence names no one.
        const member = (paired.user?.classroom_memberships.length ?? 0) > 0;
        const name = member ? paired.user?.name?.trim() : undefined;
        throw new LtiGradebookRefusal('launch_paired', {
          ...(name
            ? {
                message:
                  `This LMS learner already opened the class from the LMS as ${name}: ` +
                  `only ${name} can be matched to them.`,
              }
            : {}),
        });
      }
      const other = await tx.ltiRosterMember.findFirst({
        where: {
          course_link_id: row.course_link_id,
          matched_user_id: userId,
          id: { not: row.id },
        },
        select: { id: true },
      });
      if (other) return refuse('already_matched');
    }
    // Nothing to do: undoing where staff matched no one, or picking the
    // student staff's confirmed match already names.
    // Except that a pick again frees the login of a block another row's change left on it.
    const free = () =>
      freeUnmatchedKeyInTx(tx, { classroomId, userKey: row.user_key, before, now: userId });
    const same = before === userId && (userId === null ? !held : row.match === 'confirmed');
    const freedAgain = same && userId !== null ? await free() : 0;
    if (same && freedAgain === 0) {
      return {
        changed: false as const,
        row,
        before,
        userId,
        pairs: [] as GradePair[],
        freed: 0,
      };
    }
    await tx.ltiRosterMember.update({
      where: { id: row.id },
      data: userId
        ? {
            match: 'confirmed',
            matched_user_id: userId,
            proposed_user_id: null,
            candidate_user_ids: [],
            proposal_flagged: false,
            confirmed_by: actor?.userId ?? null,
            confirmed_at: new Date(),
            email: null,
          }
        : {
            match: 'none',
            matched_user_id: null,
            proposed_user_id: null,
            candidate_user_ids: [],
            proposal_flagged: false,
            confirmed_by: null,
            confirmed_at: null,
          },
    });
    const freed = freedAgain || (await free());
    const targets = await syncColumnTargets(tx, row.course_link_id);
    return {
      changed: true as const,
      row,
      before,
      userId,
      pairs: targets.pairs,
      freed,
    };
  });
  if (!outcome.changed) return { changed: false, audit: { written: 0, missed: 0 } };
  await queuePairs(outcome.pairs);
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LTI_ROSTER',
    resourceId: outcome.userId ?? outcome.before,
    action: 'UPDATE',
    data: {
      kind: 'roster_match',
      course_link_id: outcome.row.course_link_id,
      member_id: outcome.row.id,
      change: change.kind,
      ...(outcome.before && outcome.before !== outcome.userId
        ? { previous_user_id: outcome.before }
        : {}),
      ...(outcome.freed > 0 ? { key_blocks_cleared: outcome.freed } : {}),
    },
  });
  return { changed: true, audit };
}

// ─── Staff: reads ─────────────────────────────────────────────────────────────

export const ROSTER_PAGE_MAX = 500;
export const ROSTER_PAGE_DEFAULT = 200;

export const MATCHES = [
  'none',
  'proposed',
  'conflict',
  'launch',
  'confirmed',
] as const satisfies readonly LtiRosterMatch[];
export const isRosterMatch = (value: unknown): value is LtiRosterMatch =>
  typeof value === 'string' && (MATCHES as readonly string[]).includes(value);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The VIEW row of a staff read of the roster or the sync state, the same on
 * the web and the MCP: the classroom as its resource, and the filters given
 * as its data (ids and fixed values only: a course link or assignment id only
 * when it is a uuid, a match only when it is one).
 */
export function gradebookReadAudit(
  classroomId: string,
  filters: {
    courseLinkId?: unknown;
    match?: unknown;
    assignmentId?: unknown;
    refusedOnly?: unknown;
  }
): { resourceId: string; data: Record<string, string | number> } {
  const id = (value: unknown) => (typeof value === 'string' && UUID.test(value) ? value : null);
  const courseLinkId = id(filters.courseLinkId);
  const assignmentId = id(filters.assignmentId);
  return {
    resourceId: classroomId,
    data: {
      ...(courseLinkId ? { course_link_id: courseLinkId } : {}),
      ...(isRosterMatch(filters.match) ? { match: filters.match } : {}),
      ...(assignmentId ? { assignment_id: assignmentId } : {}),
      // 1, not true: the MCP's audit data takes strings and numbers.
      ...(filters.refusedOnly === true ? { refused_only: 1 } : {}),
    },
  };
}

/**
 * A person on the roster screen: a current member of the classroom only. What
 * tells same-named people apart comes with the name: their username on the
 * classroom's git provider, and for the OWNER their address masked
 * (`maskAddress`; the OWNER reads addresses on the Students page).
 */
interface Person {
  id: string;
  name: string | null;
  login: string | null;
  email?: string | null;
}

/** The user fields a `Person` is built from (read when called, not at import). */
const personUserSelect = () => ({ name: true, email: true, ...GIT_IDENTITY_PUBLIC }) as const;

const personOf = (
  id: string,
  user: WithGitAccounts & { name: string | null; email: string | null },
  provider: string | null,
  withEmail: boolean
): Person => ({
  id,
  name: user.name,
  login: gitUsername(user, provider),
  ...(withEmail ? { email: maskAddress(user.email) } : {}),
});

/**
 * The classroom's course links, for the screen's heading: platform name,
 * course key, whether gradebook sync is on, whether the link syncs at all
 * and why not (`courseSyncRefusal`, and every reason, `syncBlocks`), every
 * reason its columns cannot be made (`columnBlocks`), the last complete
 * sync's time, and the last run's failure.
 */
export async function courseLinksForStaff(classroomId: string, db: Db = getPrisma()) {
  const links = await db.ltiCourseLink.findMany({
    where: { classroom_id: classroomId },
    orderBy: { created_at: 'asc' },
    include: LINK_INCLUDE,
  });
  return links.map(l => ({
    id: l.id,
    platform: l.platform.name,
    canvas: l.platform.kind === 'canvas',
    course_key: l.course_key,
    gradebook_sync: l.gradebook_sync,
    syncs: courseSyncRefusal(l) === null,
    /** Why it does not sync (`courseSyncRefusal`), or null. */
    not_syncing: courseSyncRefusal(l),
    /** Every reason its removed columns can be neither found again nor made (`columnBlocks`). */
    column_blocks: columnBlocks(l),
    /** Every reason it does not sync (`syncBlocks`); empty when it syncs. */
    sync_blocks: syncBlocks(l),
    /** The last complete pull with nothing failed. */
    synced_at: l.roster_synced_at,
    sync_error: l.roster_sync_error,
  }));
}

/** Whether the classroom has an LMS course link (the gradebook's link to Gradebook → LMS). */
export async function hasCourseLink(classroomId: string, db: Db = getPrisma()) {
  return (
    (await db.ltiCourseLink.findFirst({
      where: { classroom_id: classroomId },
      select: { id: true },
    })) !== null
  );
}

/**
 * The assignments with a grade target through the classroom's course links,
 * for the sync state's filter: ids and titles only, by title.
 */
export async function gradeSyncAssignments(classroomId: string, db: Db = getPrisma()) {
  return db.assignment.findMany({
    where: {
      module: { classroom_id: classroomId },
      lti_grade_targets: { some: { course_link: { classroom_id: classroomId } } },
    },
    select: { id: true, title: true },
    orderBy: { title: 'asc' },
  });
}

/**
 * The classroom's STUDENTs a roster row may be matched to (the screen's pick
 * list, the same set `matchRosterMember` accepts), by name: each as a
 * `Person` (the masked address only `withEmails`, the OWNER's list).
 */
export async function matchableStudents(
  classroomId: string,
  { withEmails = false }: { withEmails?: boolean } = {},
  db: Db = getPrisma()
) {
  const [rows, provider] = await Promise.all([
    db.classroomMembership.findMany({
      where: { classroom_id: classroomId, role: 'STUDENT' },
      select: { user: { select: { id: true, ...personUserSelect() } } },
      orderBy: { user: { name: 'asc' } },
    }),
    findClassroomGitProvider(classroomId, db),
  ]);
  return rows.map(r => personOf(r.user.id, r.user, provider, withEmails));
}

/**
 * One page of the classroom's LMS roster (keyset on the row id), for staff:
 * each learner's LMS name, the match and its student, a proposal's flag, a
 * conflict's candidates, when they dropped, and whether the matched student
 * has yet to accept their invite (`invite_pending`: the match stands, and
 * nothing is sent until they accept). Only the OWNER (`viewer`)
 * gets the LMS email (always unverified by Classmoji), people's masked
 * addresses and `drop_proposed`. People are named only while they are members
 * of this classroom.
 */
export async function rosterForStaff(
  {
    classroomId,
    viewer,
    courseLinkId,
    match,
    cursor,
    limit = ROSTER_PAGE_DEFAULT,
  }: {
    classroomId: string;
    viewer: RosterViewer;
    courseLinkId?: string;
    match?: LtiRosterMatch;
    cursor?: string;
    limit?: number;
  },
  db: Db = getPrisma()
) {
  if (!viewer.canRead) return { rows: [], next_cursor: null, count: 0 };
  const take = Math.min(Math.max(1, Math.floor(limit)), ROSTER_PAGE_MAX);
  const where: Prisma.LtiRosterMemberWhereInput = {
    course_link: { classroom_id: classroomId },
    ...(courseLinkId ? { course_link_id: courseLinkId } : {}),
    ...(match ? { match } : {}),
  };
  const [rows, count] = await Promise.all([
    db.ltiRosterMember.findMany({
      where: { ...where, ...(cursor ? { id: { gt: cursor } } : {}) },
      orderBy: { id: 'asc' },
      take: take + 1,
    }),
    db.ltiRosterMember.count({ where }),
  ]);
  const page = rows.slice(0, take);
  const ids = new Set<string>();
  for (const r of page) {
    if (r.matched_user_id) ids.add(r.matched_user_id);
    if (r.proposed_user_id) ids.add(r.proposed_user_id);
    r.candidate_user_ids.forEach(id => ids.add(id));
  }
  const [members, provider] = await Promise.all([
    db.classroomMembership.findMany({
      where: { classroom_id: classroomId, user_id: { in: [...ids] } },
      select: {
        user_id: true,
        role: true,
        has_accepted_invite: true,
        user: { select: personUserSelect() },
      },
    }),
    findClassroomGitProvider(classroomId, db),
  ]);
  const people = new Map<string, Person>();
  const studentIds = new Set<string>();
  const pendingStudentIds = new Set<string>();
  for (const m of members) {
    people.set(m.user_id, personOf(m.user_id, m.user, provider, viewer.isOwner));
    if (m.role === 'STUDENT') studentIds.add(m.user_id);
    if (m.role === 'STUDENT' && !m.has_accepted_invite) pendingStudentIds.add(m.user_id);
  }
  const person = (id: string | null) => (id ? (people.get(id) ?? null) : null);
  return {
    rows: page.map(r => ({
      id: r.id,
      course_link_id: r.course_link_id,
      lms_name: r.name,
      ...(viewer.isOwner ? { lms_email: r.email } : {}),
      match: r.match,
      student: person(r.matched_user_id),
      proposed: person(r.proposed_user_id),
      proposal_flagged: r.proposal_flagged,
      candidates: r.candidate_user_ids.map(person).filter((p): p is Person => p !== null),
      confirmed_at: r.confirmed_at,
      dropped_at: r.dropped_at,
      /** Matched to a student who has yet to accept their invite: sent once they accept. */
      invite_pending:
        (r.match === 'launch' || r.match === 'confirmed') &&
        !!r.matched_user_id &&
        pendingStudentIds.has(r.matched_user_id),
      ...(viewer.isOwner
        ? {
            drop_proposed:
              !!r.dropped_at &&
              (r.match === 'launch' || r.match === 'confirmed') &&
              !!r.matched_user_id &&
              studentIds.has(r.matched_user_id),
          }
        : {}),
    })),
    next_cursor: rows.length > take ? page[page.length - 1]!.id : null,
    count,
  };
}

/** Removed columns the sync state lists at most. */
const REMOVED_COLUMNS_SHOWN = 100;

/**
 * One page of the classroom's grade targets' sync state (keyset on the target
 * id), for staff, optionally of one course link or assignment: the item, the
 * student, where it goes (a launched item or a column, and whether the LMS
 * answered that the column is gone), the last score sent and when it was
 * computed, the last score the LMS refused and when, and the deadline last
 * handled. Only targets of current accepted STUDENTs of the classroom,
 * through its own course links. Beside the first page (none with a `cursor`),
 * the columns the LMS removed (`removed_columns`, under the same filters):
 * each one's id, course link and assignment, for "Make again".
 */
export async function gradeSyncStatus(
  {
    classroomId,
    viewer,
    courseLinkId,
    assignmentId,
    refusedOnly = false,
    cursor,
    limit = ROSTER_PAGE_DEFAULT,
  }: {
    classroomId: string;
    viewer: RosterViewer;
    courseLinkId?: string;
    assignmentId?: string;
    refusedOnly?: boolean;
    cursor?: string;
    limit?: number;
  },
  db: Db = getPrisma()
) {
  if (!viewer.canRead) return { rows: [], next_cursor: null, removed_columns: [] };
  const take = Math.min(Math.max(1, Math.floor(limit)), ROSTER_PAGE_MAX);
  // Beside the first page only: a later page of the same read carries none.
  const removed = cursor
    ? []
    : await db.ltiGradeColumn.findMany({
        where: {
          course_link: { classroom_id: classroomId },
          gone_at: { not: null },
          ...(courseLinkId ? { course_link_id: courseLinkId } : {}),
          ...(assignmentId ? { assignment_id: assignmentId } : {}),
        },
        orderBy: [{ assignment: { title: 'asc' } }, { id: 'asc' }],
        take: REMOVED_COLUMNS_SHOWN,
        select: {
          id: true,
          course_link_id: true,
          assignment: { select: { id: true, title: true } },
        },
      });
  const rows = await db.ltiGradeTarget.findMany({
    where: {
      course_link: { classroom_id: classroomId },
      user: {
        classroom_memberships: {
          some: {
            classroom_id: classroomId,
            role: 'STUDENT',
            has_accepted_invite: true,
          },
        },
      },
      ...(courseLinkId ? { course_link_id: courseLinkId } : {}),
      ...(assignmentId ? { assignment_id: assignmentId } : {}),
      // A gone column's refusals are the column's, shown as removed instead.
      ...(refusedOnly
        ? {
            refused_at: { not: null },
            OR: [{ column_id: null }, { column: { gone_at: null } }],
          }
        : {}),
      ...(cursor ? { id: { gt: cursor } } : {}),
    },
    orderBy: { id: 'asc' },
    take: take + 1,
    select: {
      id: true,
      course_link_id: true,
      column_id: true,
      column: { select: { gone_at: true } },
      assignment: { select: { id: true, title: true } },
      page: { select: { id: true, title: true } },
      user: { select: { id: true, name: true } },
      last_score_sent: true,
      last_sent_at: true,
      refused_score: true,
      refused_at: true,
      refused_reason: true,
      deadline_handled_for: true,
    },
  });
  const page = rows.slice(0, take);
  return {
    rows: page.map(t => {
      // The LMS answered that the column is gone: nothing is sent to it, and
      // the 404s that told us so are not shown as refused scores.
      const gone = !!t.column?.gone_at;
      return {
        id: t.id,
        course_link_id: t.course_link_id,
        source: t.column_id ? ('column' as const) : ('item' as const),
        column_id: t.column_id,
        column_gone: gone,
        assignment: t.assignment,
        page: t.page,
        student: t.user,
        last_score_sent: t.last_score_sent,
        last_sent_at: t.last_sent_at,
        refused_score: gone ? null : t.refused_score,
        refused_at: gone ? null : t.refused_at,
        /**
         * `unpublished`: the LMS assignment is not published (Canvas's 422 says
         * so); `gone`: the LMS removed a launched item's line item, and nothing
         * is sent to it.
         */
        refused_reason: gone ? null : t.refused_reason,
        deadline_handled_for: t.deadline_handled_for,
      };
    }),
    next_cursor: rows.length > take ? page[page.length - 1]!.id : null,
    /** The columns the LMS removed, each one `remakeColumns` may make again. */
    removed_columns: removed,
  };
}

// ─── Setup: the switch ────────────────────────────────────────────────────────

/**
 * The classroom's course link whose gradebook sync may be switched, or the
 * refusal `setCourseLinkGradebookSync` answers (another classroom's link as
 * missing, a link not on Canvas). Writes nothing: a surface that changes
 * several settings at once asks it before its first write.
 */
export async function gradebookSyncLink(
  { linkId, classroomId }: { linkId: string; classroomId: string },
  db: Db = getPrisma()
) {
  const link = await db.ltiCourseLink.findUnique({
    where: { id: linkId },
    include: LINK_INCLUDE,
  });
  if (!link) return refuse('not_found');
  if (link.classroom_id !== classroomId) return refuse('not_found', true);
  if (link.platform.kind !== 'canvas') return refuse('not_canvas');
  return link;
}

/** Why turning gradebook sync on started no course sync. */
export type GradebookSyncNotStarted =
  | 'class_not_open'
  | 'not_set_up'
  | 'not_configured'
  | 'start_failed';

/**
 * What the switch's answer says when it started no sync, one sentence per
 * reason (the settings screen and MCP `lti_course_link_update` alike).
 */
export const GRADEBOOK_SYNC_NOT_STARTED: Record<GradebookSyncNotStarted, string> = {
  class_not_open: 'Gradebook sync on. It syncs once the class is active.',
  not_set_up:
    'Gradebook sync on. It syncs once the course link is approved and its platform is turned on.',
  not_configured: 'Gradebook sync on. Syncing is not available on this server.',
  start_failed: 'Gradebook sync on. The first sync could not start now, and will run on its own.',
};

/**
 * Turns a Canvas course link's gradebook sync on or off (LTI setup: the
 * surfaces gate it as the other course link switches). Off makes no new
 * column targets and sends nothing through the ones kept (each run skips
 * them, `sync_off`), so on again keeps what each was sent and refused; the
 * LMS keeps its columns and their scores. On starts a course sync when the
 * link syncs (`started`), else names why not (`notStarted`, and its sentence,
 * `syncNote`). Audited for `actor` when it changed
 * (`LTI_CONNECTION` UPDATE), before the LMS emails of a link that no longer
 * syncs are cleared.
 */
export async function setCourseLinkGradebookSync(
  {
    linkId,
    classroomId,
    on,
    actor,
  }: {
    linkId: string;
    classroomId: string;
    on: boolean;
    actor: AuditActor | null;
  },
  {
    db = getPrisma(),
    trigger = defaultTrigger,
    configured = isTriggerConfigured,
  }: { db?: Db; trigger?: CourseSyncTrigger; configured?: () => boolean } = {}
) {
  const link = await gradebookSyncLink({ linkId, classroomId }, db);
  if (link.gradebook_sync === on)
    return { changed: false, started: false, syncNote: null, audit: NO_SERVICE_AUDIT };
  await db.$transaction(async (tx: Tx) => {
    await lockRoster(tx, link.id);
    await tx.ltiCourseLink.update({
      where: { id: link.id },
      data: { gradebook_sync: on },
    });
  });
  let started = false;
  let notStarted: GradebookSyncNotStarted | null = null;
  if (on) {
    const refusal = courseSyncRefusal({ ...link, gradebook_sync: true });
    if (refusal === 'class_not_open') notStarted = 'class_not_open';
    else if (refusal) notStarted = 'not_set_up';
    else if (!configured()) notStarted = 'not_configured';
    else {
      try {
        await trigger({ courseLinkId: link.id }, courseSyncOptions(link.id));
        started = true;
      } catch (error) {
        // The daily run syncs it; the switch stands.
        notStarted = 'start_failed';
        reportError(error, {
          surface: 'lti.gradebook_sync',
          tags: { course_link_id: link.id },
        });
      }
    }
  }
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LTI_CONNECTION',
    resourceId: link.id,
    action: 'UPDATE',
    data: {
      kind: 'course_link',
      field: 'gradebook_sync',
      value: on,
      ...(on ? { started } : {}),
    },
  });
  if (!on) {
    try {
      await clearIdleRosterEmails({ linkIds: [link.id] }, db);
    } catch (error) {
      // The daily run clears them; the switch stands.
      reportError(error, {
        surface: 'lti.gradebook_sync',
        tags: { course_link_id: link.id, step: 'emails' },
      });
    }
  }
  return {
    changed: true,
    started,
    ...(notStarted ? { notStarted } : {}),
    // The answer's sentence when it turned sync on and started none.
    syncNote: notStarted ? GRADEBOOK_SYNC_NOT_STARTED[notStarted] : null,
    audit,
  };
}

// ─── Staff: sync now ──────────────────────────────────────────────────────────

type CourseSyncTrigger = (
  payload: { courseLinkId: string },
  options: ReturnType<typeof courseSyncOptions>
) => Promise<unknown>;

const defaultTrigger: CourseSyncTrigger = (payload, options) =>
  withTimeLimit(tasks.trigger(LTI_COURSE_SYNC_TASK_ID, payload, options), TRIGGER_CALL_LIMIT_MS);

/**
 * A course sync Trigger did not start (it refused, or did not answer in
 * time): the request may be made again. Its message is the one sentence the
 * web and the MCP answer.
 */
export class CourseSyncNotStarted extends Error {
  constructor(options?: { cause?: unknown }) {
    super('The course sync could not be started. Try again.', options);
    this.name = 'CourseSyncNotStarted';
  }
}

/**
 * Asks for a course sync of one of the classroom's course links now. Refused
 * (`not_eligible`) for a link that does not sync, and answered as missing for
 * another classroom's. One run is started per link a minute (the
 * `course_sync_request` counter): a repeat within it starts nothing and
 * writes no row (`repeated`). The caller's row is written once Trigger took
 * the run; a failed start takes its count back (from the minute it was
 * counted in) and throws `CourseSyncNotStarted`.
 */
export async function requestCourseSync(
  {
    classroomId,
    courseLinkId,
    actor,
  }: { classroomId: string; courseLinkId: string; actor: AuditActor | null },
  {
    db = getPrisma(),
    trigger = defaultTrigger,
    configured = isTriggerConfigured,
  }: { db?: Db; trigger?: CourseSyncTrigger; configured?: () => boolean } = {}
) {
  const link = await db.ltiCourseLink.findUnique({
    where: { id: courseLinkId },
    include: LINK_INCLUDE,
  });
  if (!link) return refuse('not_found');
  if (link.classroom_id !== classroomId) return refuse('not_found', true);
  if (courseSyncRefusal(link) || !configured()) return refuse('not_eligible');
  const hit = await countHit('course_sync_request', link.id, db);
  if (!hit.within) {
    return { requested: true, repeated: true, audit: NO_SERVICE_AUDIT };
  }
  try {
    await trigger({ courseLinkId: link.id }, courseSyncOptions(link.id));
  } catch (error) {
    await releaseLimit('course_sync_request', link.id, hit.windowStart, db).catch(() => {});
    throw new CourseSyncNotStarted({ cause: error });
  }
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LTI_ROSTER',
    resourceId: link.id,
    action: 'UPDATE',
    data: { kind: 'course_sync_requested', course_link_id: link.id },
  });
  return { requested: true, repeated: false, audit };
}

/** Removed columns one request makes again at most. */
export const REMAKE_COLUMNS_MAX = 50;

/**
 * Makes columns the LMS removed again: clears each one's row (its targets go
 * with it, as the column did in the LMS) under the roster lock, so the next
 * course sync makes a new line item for the assignment, and starts that sync
 * (outside `requestCourseSync`'s once-a-minute turn: a sync already started
 * may have made its columns, and each column is made again once; a start
 * Trigger refused leaves the daily run to make it). Every refusal comes before any change: a column or
 * link missing or of another classroom (answered as missing), a column of
 * another link of the class, one still in the LMS (`column_not_gone`), a link
 * that does not sync (`not_eligible`) or syncs with gradebook sync off
 * (`gradebook_off`), and an
 * assignment no column is made for now (`column_not_made`). One row for
 * `actor` (`LTI_ROSTER` UPDATE on the link, ids only), whatever the start.
 */
export async function remakeColumns(
  {
    classroomId,
    courseLinkId,
    columnIds,
    actor,
  }: { classroomId: string; courseLinkId: string; columnIds: string[]; actor: AuditActor | null },
  {
    db = getPrisma(),
    trigger = defaultTrigger,
    configured = isTriggerConfigured,
  }: { db?: Db; trigger?: CourseSyncTrigger; configured?: () => boolean } = {}
) {
  const link = await db.ltiCourseLink.findUnique({
    where: { id: courseLinkId },
    include: LINK_INCLUDE,
  });
  if (!link) return refuse('not_found');
  if (link.classroom_id !== classroomId) return refuse('not_found', true);
  const ids = [...new Set(columnIds)];
  if (ids.length === 0 || ids.length > REMAKE_COLUMNS_MAX) return refuse('not_found');
  const columns = await db.ltiGradeColumn.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      course_link_id: true,
      assignment_id: true,
      gone_at: true,
      course_link: { select: { classroom_id: true } },
    },
  });
  if (columns.some(col => col.course_link.classroom_id !== classroomId)) {
    return refuse('not_found', true);
  }
  if (columns.length !== ids.length || columns.some(col => col.course_link_id !== link.id)) {
    return refuse('not_found');
  }
  if (columns.some(col => !col.gone_at)) return refuse('column_not_gone');
  if (courseSyncRefusal(link) || !configured()) return refuse('not_eligible');
  if (!link.gradebook_sync) return refuse('gradebook_off');
  const assignmentIds = columns.map(col => col.assignment_id);
  const made = await columnAssignments(db, link, { withoutColumn: false, assignmentIds });
  if (made.length !== assignmentIds.length) return refuse('column_not_made');

  await db.$transaction(async (tx: Tx) => {
    await lockRoster(tx, link.id);
    const { count } = await tx.ltiGradeColumn.deleteMany({
      where: { id: { in: ids }, course_link_id: link.id, gone_at: { not: null } },
    });
    // One restored in the LMS meanwhile: nothing changes.
    if (count !== ids.length) refuse('column_not_gone');
  });

  let syncStarted = false;
  try {
    await trigger({ courseLinkId: link.id }, courseSyncOptions(link.id));
    syncStarted = true;
  } catch (error) {
    // The columns stay cleared: the daily run makes them.
    reportError(error, {
      surface: 'lti.column_remake',
      tags: { course_link_id: link.id },
    });
  }
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'LTI_ROSTER',
    resourceId: link.id,
    action: 'UPDATE',
    data: {
      kind: 'columns_remade',
      course_link_id: link.id,
      assignment_ids: assignmentIds,
      sync_started: syncStarted,
    },
  });
  return { remade: ids.length, syncStarted, audit };
}

/** The trigger options of a link's course sync: one run at a time per link. */
export const courseSyncOptions = (courseLinkId: string) => ({
  concurrencyKey: `lti-course:${courseLinkId}`,
});

/**
 * Clears the LMS emails kept on rosters of links that no longer sync (no pull
 * refreshes them there), or of `linkIds` when given and they no longer sync.
 * Answers how many rows it cleared.
 */
export async function clearIdleRosterEmails(
  { linkIds }: { linkIds?: string[] } = {},
  db: Db = getPrisma()
): Promise<number> {
  const syncing = new Set(await eligibleCourseLinkIds(db));
  const holders = await db.ltiRosterMember.findMany({
    where: {
      email: { not: null },
      ...(linkIds ? { course_link_id: { in: linkIds } } : {}),
    },
    select: { course_link_id: true },
    distinct: ['course_link_id'],
  });
  const idle = holders.map(h => h.course_link_id).filter(id => !syncing.has(id));
  if (idle.length === 0) return 0;
  const { count } = await db.ltiRosterMember.updateMany({
    where: { course_link_id: { in: idle }, email: { not: null } },
    data: { email: null },
  });
  return count;
}

type BatchTrigger = (
  id: string,
  items: { payload: unknown; options: Record<string, unknown> }[]
) => Promise<unknown>;

/** Items in one `batchTrigger` call (Trigger.dev's own cap is higher). */
const QUEUE_BATCH = 500;

/** Queues the grade sync of each pair a course sync made a target for, in batches. */
export async function queueCoursePairs(pairs: GradePair[], batchTrigger: BatchTrigger) {
  for (let i = 0; i < pairs.length; i += QUEUE_BATCH) {
    await batchTrigger(
      LTI_GRADE_SYNC_TASK_ID,
      pairs
        .slice(i, i + QUEUE_BATCH)
        .map(pair => ({ payload: pair, options: syncTriggerOptions(pair) }))
    );
  }
}

/**
 * The daily run: one course sync queued per link that syncs (each its own
 * run, one at a time per link), and the LMS emails of links that no longer
 * sync cleared. Answers the counts.
 */
export async function queueDailyCourseSyncs(
  batchTrigger: BatchTrigger,
  db: Db = getPrisma()
): Promise<{ links: number; emailsCleared: number }> {
  const ids = await eligibleCourseLinkIds(db);
  for (let i = 0; i < ids.length; i += QUEUE_BATCH) {
    await batchTrigger(
      LTI_COURSE_SYNC_TASK_ID,
      ids.slice(i, i + QUEUE_BATCH).map(courseLinkId => ({
        payload: { courseLinkId },
        options: courseSyncOptions(courseLinkId),
      }))
    );
  }
  return {
    links: ids.length,
    emailsCleared: await clearIdleRosterEmails({}, db),
  };
}

/** The course links the daily run syncs: eligible by `courseSyncRefusal`'s rule. */
export async function eligibleCourseLinkIds(db: Db = getPrisma()): Promise<string[]> {
  const rows = await db.ltiCourseLink.findMany({
    where: {
      approved_at: { not: null },
      disabled_at: null,
      install: { approved_at: { not: null }, disabled_at: null },
      platform: { kind: 'canvas', disabled_at: null },
      classroom: { status: 'ACTIVE', is_archived: false, is_example: false },
      OR: [{ gradebook_sync: true }, { classroom: { lti_learner_accounts: 'classmoji' } }],
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  return rows.map(r => r.id);
}
