import { LtiRefusal } from '@classmoji/services/lti';
import { prisma } from '~/utils/db.server';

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
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every(v => typeof v === 'string' || typeof v === 'number')) {
    return value.join(', ').slice(0, MAX_VALUE);
  }
  return JSON.stringify(value).slice(0, MAX_VALUE);
};

/**
 * A stored `proof_launch` or `bind_launch` as label and value lines, in the
 * order its keys were written. The launch (PR 1b) writes it; this shows
 * whatever fields it holds rather than assuming a shape.
 */
export function launchFields(json: unknown): LaunchField[] | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const fields: LaunchField[] = [];
  for (const [key, value] of Object.entries(json as Record<string, unknown>)) {
    const shown = text(value);
    if (shown !== null && shown !== '') fields.push([key, shown]);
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
