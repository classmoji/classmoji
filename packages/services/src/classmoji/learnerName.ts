/**
 * How a learner's name shows to other learners: the one rule every surface
 * that shows one learner's name to another reads (forms' roster options and
 * peer reviews, team pages and `list_teams`, page comments on the app and the
 * class site).
 *
 * The classroom's mode is `ClassroomSettings.learner_name_display` when the
 * owner set it, else `first_initial` when the classroom has a course link on
 * a Coursera platform (any state), else `full`.
 *
 * Who gets which name:
 *   - the person themself always gets their own name in full;
 *   - teaching staff (an accepted OWNER, TEACHER or ASSISTANT membership)
 *     always see full names, and their own names always show in full: they
 *     are not learners;
 *   - everyone else sees each learner's name in the classroom's mode;
 *   - a test student (`is_test_student` membership) is "Test student" to
 *     everyone.
 *
 * Names are shortened on the server, per viewer, when a read is answered;
 * nothing stored changes.
 */

import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import type { LearnerNameDisplay } from '@classmoji/database/client';
import { withLogin } from '@classmoji/utils';
import type { FormField } from './formContract.ts';

export type LearnerNameMode = LearnerNameDisplay;

/** What a test student is called, on every surface and in every mode. */
export const TEST_STUDENT_LABEL = 'Test student';

const STAFF_ROLES: ReadonlySet<string> = new Set(['OWNER', 'TEACHER', 'ASSISTANT']);

/** True for a role on the teaching team. */
export const isTeachingRole = (role: string | null | undefined): boolean =>
  Boolean(role && STAFF_ROLES.has(role));

/** A stored setting value read defensively: a mode, or null for anything else. */
export function parseLearnerNameMode(value: unknown): LearnerNameMode | null {
  return value === 'full' || value === 'first_initial' ? value : null;
}

/**
 * "Ada Lovelace" → "Ada L.": the first word and the initial of the last word
 * with a period. A one-word name stays as it is.
 */
export function shortLearnerName(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return words[0] ?? '';
  const initial = Array.from(words[words.length - 1])[0];
  return `${words[0]} ${initial}.`;
}

/**
 * A learner's name in `mode`. A test student is "Test student" in every mode.
 * A missing or blank name answers null, so each surface keeps the fallback it
 * shows for a nameless user.
 */
export function displayLearnerName(
  person: { name?: string | null; isTestStudent?: boolean },
  mode: LearnerNameMode
): string | null {
  if (person.isTestStudent) return TEST_STUDENT_LABEL;
  const name = person.name;
  if (!name || name.trim() === '') return null;
  return mode === 'first_initial' ? shortLearnerName(name) : name;
}

/** The classroom's mode from its setting and whether it has a Coursera course link. */
export function resolveLearnerNameMode(
  setting: LearnerNameMode | null | undefined,
  hasCourseraLink: boolean
): LearnerNameMode {
  return parseLearnerNameMode(setting) ?? (hasCourseraLink ? 'first_initial' : 'full');
}

/** The classroom's mode, read from its settings row and its course links. */
export async function learnerNameMode(classroomId: string): Promise<LearnerNameMode> {
  const prisma = getPrisma();
  const settings = await prisma.classroomSettings.findUnique({
    where: { classroom_id: classroomId },
    select: { learner_name_display: true },
  });
  const setting = parseLearnerNameMode(settings?.learner_name_display);
  if (setting) return setting;
  const coursera = await prisma.ltiCourseLink.findFirst({
    where: { classroom_id: classroomId, platform: { kind: 'coursera' } },
    select: { id: true },
  });
  return resolveLearnerNameMode(null, Boolean(coursera));
}

/** A person as the namer reads them; a null id is a deleted user. */
export interface NamedPerson {
  id: string | null | undefined;
  name: string | null | undefined;
}

/** The names one viewer gets in one classroom. */
export interface LearnerNamer {
  /** The mode this viewer sees learners' names in (`full` for teaching staff). */
  readonly mode: LearnerNameMode;
  /** The person's name for this viewer; null when they have no name (keep the surface's fallback). */
  name(person: NamedPerson): string | null;
  /** True when this viewer gets the person's name shortened. */
  shortens(id: string | null | undefined): boolean;
  /**
   * The person's git login for this viewer: withheld (null) wherever their
   * name is shortened, since a login usually spells the name out, except to a
   * teammate (`teammate: true`), who sees it on the shared repository anyway.
   */
  login(
    id: string | null | undefined,
    login: string | null | undefined,
    options?: { teammate?: boolean }
  ): string | null;
}

/**
 * The namer for one viewer in one classroom.
 *
 * `viewerRole` is the role the caller's gate read (the MCP's, under a role
 * ceiling, included); without it the viewer's own accepted memberships decide.
 * A null `viewerId` is an anonymous visitor.
 */
export async function learnerNamerFor({
  classroomId,
  viewerId,
  viewerRole,
}: {
  classroomId: string;
  viewerId: string | null | undefined;
  viewerRole?: string | null;
}): Promise<LearnerNamer> {
  const rows = await getPrisma().classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      OR: [
        { role: { in: ['OWNER', 'TEACHER', 'ASSISTANT'] }, has_accepted_invite: true },
        { is_test_student: true },
      ],
    },
    select: { user_id: true, role: true, is_test_student: true, has_accepted_invite: true },
  });
  const staff = new Set<string>();
  const testStudents = new Set<string>();
  for (const row of rows) {
    if (row.is_test_student) testStudents.add(row.user_id);
    if (row.has_accepted_invite && isTeachingRole(row.role)) staff.add(row.user_id);
  }
  const viewerIsStaff =
    viewerRole !== undefined
      ? isTeachingRole(viewerRole)
      : Boolean(viewerId && staff.has(viewerId));
  const mode: LearnerNameMode = viewerIsStaff ? 'full' : await learnerNameMode(classroomId);
  return namerFrom({ mode, viewerId: viewerId ?? null, staff, testStudents });
}

/**
 * A namer from what is already known: the viewer's mode, the classroom's
 * accepted teaching staff and its test students. `learnerNamerFor` builds one
 * from the database; tests build one directly.
 */
export function namerFrom({
  mode,
  viewerId,
  staff,
  testStudents,
}: {
  mode: LearnerNameMode;
  viewerId: string | null;
  staff: ReadonlySet<string>;
  testStudents: ReadonlySet<string>;
}): LearnerNamer {
  const shortens = (id: string | null | undefined) =>
    mode === 'first_initial' && !(id && (id === viewerId || staff.has(id)));
  return {
    mode,
    shortens,
    login(id, login, options) {
      if (!login) return null;
      return shortens(id) && !options?.teammate ? null : login;
    },
    name(person) {
      const isTestStudent = Boolean(person.id && testStudents.has(person.id));
      return displayLearnerName(
        { name: person.name, isTestStudent },
        shortens(person.id) ? 'first_initial' : 'full'
      );
    },
  };
}

/** A team row's members, renamed for the namer's viewer (nothing else changes). */
export function nameTeamMembers<
  T extends { memberships: Array<{ user: { id: string; name: string | null } }> },
>(team: T, namer: LearnerNamer): T {
  return {
    ...team,
    memberships: team.memberships.map(membership => ({
      ...membership,
      user: { ...membership.user, name: namer.name(membership.user) },
    })),
  };
}

/** A peer-review target (or a stored snapshot entry), renamed for the namer's viewer. */
export function nameReviewTarget<T extends { user_id: string; name: string }>(
  target: T,
  namer: LearnerNamer
): T {
  return { ...target, name: namer.name({ id: target.user_id, name: target.name }) ?? target.name };
}

/**
 * A stored Tier-2 snapshot (`resolved_context`) with every target renamed for
 * the namer's viewer. Anything that is not a snapshot passes through.
 */
export function nameSnapshotTargets(snapshot: unknown, namer: LearnerNamer): unknown {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  const context = snapshot as { targets?: unknown };
  if (!context.targets || typeof context.targets !== 'object') return snapshot;
  const targets: Record<string, unknown> = {};
  for (const [groupId, value] of Object.entries(context.targets as Record<string, unknown>)) {
    targets[groupId] = Array.isArray(value)
      ? value.map(entry => {
          if (!entry || typeof entry !== 'object') return entry;
          const row = entry as { user_id?: unknown; name?: unknown };
          if (typeof row.user_id !== 'string' || typeof row.name !== 'string') return entry;
          return { ...entry, name: namer.name({ id: row.user_id, name: row.name }) ?? row.name };
        })
      : value;
  }
  return { ...context, targets };
}

/** A stored roster option label, "Name (login)", without its login. */
const labelName = (label: string) => label.replace(/\s\([^()]*\)$/, '');

/**
 * Fields with every `roster_select` option drawn from the roster relabelled for
 * the namer's viewer. Options are frozen at publish as "Name (login)"; an
 * option the viewer gets shortened shows the short name alone (its login when
 * the person has no name). Teaching-team options, the viewer's own option and
 * every option a staff viewer sees keep their stored label. Option ids (user
 * ids) never change, so answers still match.
 */
export async function nameRosterOptions(
  fields: FormField[],
  namer: LearnerNamer
): Promise<FormField[]> {
  if (namer.mode === 'full') return fields;

  const rosterField = (field: FormField) =>
    field.type === 'roster_select' && String(field.optionSource ?? 'roster') === 'roster';
  const ids = new Set<string>();
  const collect = (list: FormField[]) => {
    for (const field of list) {
      if (field.type === 'repeat_group') collect((field.fields as FormField[] | undefined) ?? []);
      else if (rosterField(field)) {
        for (const option of (field.options as Array<{ id: string }> | undefined) ?? []) {
          if (namer.shortens(option.id)) ids.add(option.id);
        }
      }
    }
  };
  collect(fields);
  if (ids.size === 0) return fields;

  const users = await getPrisma().user.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, name: true, ...GIT_IDENTITY },
  });
  const byId = new Map(users.map(user => [user.id, withLogin(user)]));

  const relabel = (option: { id: string; label: string }) => {
    if (!ids.has(option.id)) return option;
    const user = byId.get(option.id);
    const label = user
      ? namer.name(user) || user.login || `Unknown member ${option.id.slice(0, 8)}`
      : namer.name({ id: option.id, name: labelName(option.label) }) || option.label;
    return { ...option, label };
  };
  const rename = (field: FormField): FormField => {
    if (field.type === 'repeat_group') {
      const inner = (field.fields as FormField[] | undefined) ?? [];
      return { ...field, fields: inner.map(rename) } as FormField;
    }
    if (!rosterField(field)) return field;
    const options = (field.options as Array<{ id: string; label: string }> | undefined) ?? [];
    return { ...field, options: options.map(relabel) } as FormField;
  };
  return fields.map(rename);
}
