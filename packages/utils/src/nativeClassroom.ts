/**
 * Git-less ("native") classrooms. A native classroom keeps the
 * `Classroom.git_org_id` every classroom has, but its GitOrganization row is
 * its own, of provider NATIVE, with no Github installation and no Gitlab
 * connection: `getGitProvider` refuses it, so a git call that slips through
 * fails instead of reaching a real organization.
 *
 * Every surface that offers something only git can do (repositories, the
 * grading queue, autograding, Github invites, git teams) asks this first.
 */

/** The provider value of a native classroom's GitOrganization. */
export const NATIVE_PROVIDER = 'NATIVE' as const;

/** Whether this GitOrganization (or its provider) is a native classroom's. */
export const isNativeOrg = (
  org: { provider?: string | null } | string | null | undefined
): boolean => (typeof org === 'string' ? org : org?.provider) === NATIVE_PROVIDER;

/** Whether this classroom runs without git (its organization is NATIVE). */
export const isNativeClassroom = (
  classroom: { git_organization?: { provider?: string | null } | null } | null | undefined
): boolean => isNativeOrg(classroom?.git_organization);

/**
 * The provider id of a native classroom's own organization row. The
 * `(provider, provider_id)` pair is unique, so each native classroom's row
 * carries its classroom's id.
 */
export const nativeOrgProviderId = (classroomId: string) => `native:${classroomId}`;

/**
 * The login of a native classroom's own organization row: `-native-<classroom
 * id>`. Github and Gitlab both refuse a name that starts with a hyphen, so no
 * real organization or group can hold it, and login lookups (the content
 * proxy's `/content/{login}/{repo}/…`, the webhook fallbacks) never meet a
 * git host's org of the same name. Safe in a URL path as it is (letters,
 * digits and hyphens).
 */
export const nativeOrgLogin = (classroomId: string) => `-native-${classroomId}`;

/**
 * The path segment that names a member on a people page
 * (`/admin/:class/students/:login`): their git username in the classroom,
 * else their user id, which the lookups accept too. In a git-less classroom
 * nobody has a username, so it is always the id.
 */
export const memberPathKey = (member: { id: string; login?: string | null }) =>
  member.login || member.id;

/** What a git-less classroom refuses: anything that needs a git host. */
export const NATIVE_CLASSROOM_REFUSAL =
  'This classroom has no Github or Gitlab, so it has no repositories.';

/** Thrown by a service asked for something only git can do in a git-less classroom. */
export class NativeClassroomError extends Error {
  readonly code = 'native_classroom' as const;
  constructor(message: string = NATIVE_CLASSROOM_REFUSAL) {
    super(message);
    this.name = 'NativeClassroomError';
  }
}

/**
 * The message of a `NativeClassroomError` (matched by its code, so a copy of
 * the class from another bundle counts too), else null: for a route's catch,
 * so the refusal reaches the person instead of a generic failure.
 */
export const nativeClassroomRefusal = (error: unknown): string | null =>
  error instanceof Error && (error as { code?: unknown }).code === 'native_classroom'
    ? error.message
    : null;

/** What staff see for a pending member of a git-less class when no address is shown. */
export const PENDING_MEMBER_LABEL = 'Invite not accepted yet';

/**
 * Who a member is shown as on staff screens (staff list, roster, their
 * detail pages). In a git-less classroom an owner adds staff, and invites
 * students, by the email of an existing account; until that person accepts,
 * showing the account's name or avatar would tell the owner whose account the
 * address is before its holder agreed to anything. So a pending member of a
 * git-less class is shown by the address alone (`showEmail`: the viewer may
 * see contact fields, i.e. an owner, who typed it), else by
 * `PENDING_MEMBER_LABEL`, and never with an image. Git classrooms are
 * unchanged: there the owner added a public git username.
 */
export const memberDisplayIdentity = (
  classroom: Parameters<typeof isNativeClassroom>[0],
  member: {
    name: string | null;
    email?: string | null;
    image?: string | null;
    has_accepted_invite: boolean;
  },
  { showEmail }: { showEmail: boolean }
): { name: string | null; image: string | null; withheld: boolean } => {
  if (!isNativeClassroom(classroom) || member.has_accepted_invite) {
    return { name: member.name, image: member.image ?? null, withheld: false };
  }
  return {
    name: (showEmail && member.email) || PENDING_MEMBER_LABEL,
    image: null,
    withheld: true,
  };
};
