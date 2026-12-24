import { LtiRefusal } from '@classmoji/services/lti';
import { prisma } from '~/utils/db.server';
import { formatDateTime } from '~/utils/time';

/**
 * Shared pieces of the Ops → LTI screens (routes/_shell.ops.lti*).
 */

/** What an action answers when the service throws: a refusal's own words, else a generic line. */
export function ltiActionError(error: unknown, what: string): { error: string } {
  if (error instanceof LtiRefusal) return { error: error.message };
  console.error(`[admin] lti ${what} failed:`, error);
  return { error: 'Could not save that. Try again.' };
}

/** The answer for a row that is not there (the service's own `not_found` wording). */
export const notFound = () => ({ error: new LtiRefusal('not_found').message });

/** One line of a proof or bind launch as the screen shows it. */
export type LaunchField = readonly [label: string, value: string];

const MAX_FIELDS = 24;
const MAX_VALUE = 300;

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.slice(0, MAX_VALUE);
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value) && value.every(v => typeof v === 'string' || typeof v === 'number')) {
    return value.join(', ').slice(0, MAX_VALUE);
  }
  return JSON.stringify(value).slice(0, MAX_VALUE);
};

/** The words for each field a launch stores (`proofRecord`, and a bind's course title). */
const LABELS: Record<string, string> = {
  course_title: 'Course',
  name: 'LMS name',
  roles: 'Roles',
  teaching_assistant: 'Teaching assistant',
  tenant: 'Tenant',
  host: 'LMS address',
  at: 'Launched',
};

/** A field with no words of its own: its key, spaced and capitalized. */
const labelFor = (key: string) => {
  if (Object.hasOwn(LABELS, key)) return LABELS[key];
  const words = key.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** A stored time as the page writes times, or null when it is not one. */
const time = (value: unknown): string | null =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? formatDateTime(value) : null;

/**
 * A stored `proof_launch` or `bind_launch` as label and value lines, in
 * `LABELS`' order (the stored JSON keeps none), any other field after. The
 * launch writes it; this shows whatever fields it holds rather than assuming
 * a shape.
 */
export function launchFields(json: unknown): LaunchField[] | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const fields: LaunchField[] = [];
  const known = Object.keys(LABELS);
  const place = (key: string) => (Object.hasOwn(LABELS, key) ? known.indexOf(key) : known.length);
  const stored = Object.entries(json as Record<string, unknown>).sort(
    ([a], [b]) => place(a) - place(b)
  );
  for (const [key, value] of stored) {
    const shown = (key === 'at' ? time(value) : null) ?? text(value);
    if (shown !== null && shown !== '') fields.push([labelFor(key), shown]);
    if (fields.length >= MAX_FIELDS) break;
  }
  return fields;
}

/** Display names of the given users (the registrants, binders and approvers a screen names). */
export async function userNames(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (wanted.length === 0) return new Map();
  const users = await prisma.user.findMany({
    where: { id: { in: wanted } },
    select: { id: true, name: true },
  });
  return new Map(users.map(u => [u.id, u.name ?? 'Unnamed']));
}
