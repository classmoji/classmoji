/**
 * Reading an LMS course's roster (LTI Names and Role Provisioning Services
 * v2): the members of the course's `context_memberships_url`, page by page
 * (`Link: rel="next"`), with a token for the roster scope. Through `ltiFetch`
 * like every call to an LMS (`readPages` in `ltiAgs.ts`): public https only,
 * no redirects, 1 MB a page, at most `LTI_PAGE_LIMIT` pages and
 * `ROSTER_READ_MAX_BYTES` in all, a bearer only to the install's API origin.
 *
 * Each member is checked and capped (control characters taken out of its
 * text): one with no `user_id`, or one longer than its column, is left out
 * and makes the read incomplete (a complete read
 * is what a drop is decided from). Canvas sends the name and email only at
 * the tool's privacy levels that allow them; a member without them has none.
 * Nothing here is logged.
 */

import {
  NRPS_SCOPE,
  readPages,
  type AgsFetchSeams,
  type AgsInstall,
  type KeyDb,
} from './ltiAgs.ts';

const MEMBERSHIP_TYPE = 'application/vnd.ims.lti-nrps.v2.membershipcontainer+json';
/** Members asked for per page (an LMS may answer with more or fewer). */
const PAGE_SIZE = 200;

/** One member of the course's roster as Classmoji keeps it. */
export interface RosterEntry {
  /** The member's LTI user id: a launch's `sub`, the AGS userId. */
  lmsUserId: string;
  name: string | null;
  email: string | null;
  roles: string[];
  /** `Active` unless the LMS says otherwise (NRPS: an absent status is Active). */
  active: boolean;
}

/** Most bytes one roster read takes, over all its pages; past it the read is incomplete. */
export const ROSTER_READ_MAX_BYTES = 16 * 1024 * 1024;

/** C0 and C1 control characters (NUL included) and DEL. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const capped = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(CONTROL, '').trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
};

/** A member as a `RosterEntry`, or null when it has no usable `user_id`. */
export function readMember(value: unknown): RosterEntry | null {
  if (!value || typeof value !== 'object') return null;
  const member = value as Record<string, unknown>;
  // An id is used as sent, so one holding a control character is not read.
  if (typeof member.user_id !== 'string' || HAS_CONTROL.test(member.user_id)) return null;
  const lmsUserId = capped(member.user_id, 255);
  if (!lmsUserId) return null;
  const given = capped(member.given_name, 100);
  const family = capped(member.family_name, 100);
  const name =
    capped(member.name, 200) ?? ([given, family].filter(Boolean).join(' ').trim() || null);
  const email = capped(member.email, 320);
  return {
    lmsUserId,
    name,
    email: email && email.includes('@') ? email : null,
    roles: Array.isArray(member.roles)
      ? member.roles
          .filter(
            (r): r is string => typeof r === 'string' && r.length <= 200 && !HAS_CONTROL.test(r)
          )
          .slice(0, 20)
          // Sorted, so an LMS listing them in another order changes nothing.
          .sort()
      : [],
    active: member.status === undefined || member.status === 'Active',
  };
}

/**
 * The course's members. `complete` is false when a page was left unread (at
 * the page limit, or once `outOfTime` answers true) or a member could not be
 * read: such a read adds and updates members but drops no one.
 */
export async function readMemberships(
  {
    install,
    apiOrigin,
    membershipsUrl,
  }: { install: AgsInstall; apiOrigin: string; membershipsUrl: string },
  options: {
    now?: Date;
    db?: KeyDb;
    outOfTime?: () => boolean;
    __testOnly?: AgsFetchSeams;
  } = {}
): Promise<{ members: RosterEntry[]; complete: boolean }> {
  let url: URL;
  try {
    url = new URL(membershipsUrl);
  } catch {
    return { members: [], complete: false };
  }
  if (!url.searchParams.has('limit')) url.searchParams.set('limit', String(PAGE_SIZE));
  const { pages, complete } = await readPages(
    {
      install,
      apiOrigin,
      url: url.toString(),
      scope: NRPS_SCOPE,
      accept: MEMBERSHIP_TYPE,
      prefix: 'roster',
      maxTotalBytes: ROSTER_READ_MAX_BYTES,
    },
    options
  );
  const members = new Map<string, RosterEntry>();
  let unreadable = false;
  for (const page of pages) {
    const list = (page as { members?: unknown } | null)?.members;
    if (!Array.isArray(list)) {
      unreadable = true;
      continue;
    }
    for (const raw of list) {
      const entry = readMember(raw);
      if (!entry) {
        unreadable = true;
        continue;
      }
      members.set(entry.lmsUserId, entry);
    }
  }
  return { members: [...members.values()], complete: complete && !unreadable };
}
