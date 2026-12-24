import { namedAction } from '~/utils/namedAction.server';
import invariant from 'tiny-invariant';
import {
  ClassmojiService,
  TeamServiceError,
  describeTeamFailureReason,
  teamServiceErrorText,
  type TeamFailureReason,
} from '@classmoji/services';
import { ActionTypes } from '~/constants';
import { requireClassroomAdmin, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import { auditActor } from '~/utils/auditActor.server';
import { GITLAB_UNSUPPORTED } from '~/utils/gitlabGuard.server';
import { teamMembersSkippedNote, teamProviderSkippedNote } from '~/utils/gitWeb';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { uuidString } from '@classmoji/utils/zod-formats';
import getPrisma, { gitAccountFilter, type GitUsernameScope } from '@classmoji/database';

/**
 * Every mutation here delegates to ClassmojiService.teamAdmin, which resolves
 * the team through the classroom before it touches GitHub. The route keeps the
 * auth gates and the callout payload shapes; the service owns validation,
 * ordering and per-item failure reporting, and records each change for the
 * actor every intent passes (`web:teams.<intent>`). A change the service made
 * in Classmoji only (the team has no Github team of its own) says so.
 */
const errorMessage = (error: TeamServiceError, slug: string) => {
  switch (error.code) {
    case 'invalid_name':
      // A missing name, or one longer than Github allows.
      return teamServiceErrorText(error);
    case 'no_org_configured':
      return 'No Github organization or Gitlab group configured';
    case 'provider_unsupported':
      return GITLAB_UNSUPPORTED;
    case 'team_not_found':
      return `Team @${slug} was not found in this classroom.`;
    case 'reserved_name':
      return 'That name is reserved for classroom teams. Please choose a different name.';
    case 'name_collision':
    case 'name_refused':
      return teamServiceErrorText(error);
    case 'user_not_found':
      return 'That person is not a member of this classroom.';
    case 'tag_not_found':
      return 'That tag is not on this team.';
    // Only removeTeamTag raises this here: a team keeps at least one tag.
    case 'tag_required':
      return `A team needs at least one tag, so the last tag on @${slug} can't be removed.`;
    default:
      return 'Could not complete this action.';
  }
};

/**
 * The service reports per-item failures as reason CODES, not raw provider or
 * database messages. The UI renders whatever it is handed, so the code is
 * turned into its phrase here, at the boundary — the client never sees the
 * vocabulary and the failure cards need no mapping of their own.
 */
const toDisplayFailures = <T extends { error: TeamFailureReason }>(failed: T[]) =>
  failed.map(f => ({ ...f, error: describeTeamFailureReason(f.error) }));

/** At most this many people per request, as `team_members_add` allows. */
const MAX_MEMBERS = 100;

/**
 * A JSON list of logins (1–100 characters each), or none: anything else is
 * dropped, and a repeated login counts once.
 */
const loginList = (value: unknown): string[] =>
  Array.isArray(value)
    ? [
        ...new Set(
          value.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 100)
        ),
      ]
    : [];

/** A login as the service looks it up: a leading @ and spaces dropped, case ignored. */
const loginKey = (login: string) => login.replace('@', '').trim().toLowerCase();

/**
 * `logins` without those of the members of `classroomId` that `ids` names
 * (their username on the classroom's git server, `scope`), so one person named
 * both ways counts once toward MAX_MEMBERS.
 */
const loginsNotNamedById = async (
  logins: string[],
  ids: string[],
  classroomId: string,
  scope: GitUsernameScope
) => {
  const users = await getPrisma().user.findMany({
    where: { id: { in: ids }, classroom_memberships: { some: { classroom_id: classroomId } } },
    select: {
      accounts: {
        where: { ...gitAccountFilter(scope), username: { not: null } },
        select: { username: true },
      },
    },
  });
  const named = new Set(users.flatMap(u => u.accounts.map(a => loginKey(a.username!))));
  return logins.filter(login => !named.has(loginKey(login)));
};

const isUuid = (value: unknown): value is string => uuidString().safeParse(value).success;

/**
 * A JSON list of user ids, or none: anything not in uuid form is dropped, a
 * repeated id counts once, and past MAX_MEMBERS people the rest are left out
 * (`dropped` says how many, so the answer can say so).
 */
const userIdList = (value: unknown): { ids: string[]; dropped: number } => {
  const ids = Array.isArray(value) ? [...new Set(value.filter(isUuid))] : [];
  return { ids: ids.slice(0, MAX_MEMBERS), dropped: Math.max(0, ids.length - MAX_MEMBERS) };
};

/** The note for people left out past MAX_MEMBERS, or nothing. */
const droppedNote = (dropped: number) =>
  dropped > 0
    ? ` ${dropped} more ${dropped === 1 ? 'was' : 'were'} not added: at most ${MAX_MEMBERS} people can be added at a time.`
    : '';

/** A success message, with the note when Github was left alone. */
const withSkipNote = (message: string, skipped: 'not_own' | 'gone' | null) =>
  skipped ? `${message} ${teamProviderSkippedNote(skipped)}` : message;

export const action = async ({ request, params }: Route.ActionArgs) => {
  const classSlug = params.class!;
  const slug = params.slug!;

  invariant(slug, 'Team slug is required');

  const gate = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'TEAMS',
    action: 'edit_team',
  });
  const { classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId: gate.userId, classroom, role: membership?.role },
    'web:admin.teams.$slug.edit'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();

  // The page shows the team with this slug; its id names that team and no other.
  const teamRef = async () =>
    (await ClassmojiService.team.findBySlugAndClassroomId(slug, classroom.id))?.id ?? slug;

  // Map the typed service failures onto the `{ error, action }` payload the
  // global fetcher turns into a toast; anything else keeps bubbling.
  const run = async <T>(actionType: string, work: () => Promise<T>) => {
    try {
      return { ok: true as const, value: await work() };
    } catch (error: unknown) {
      if (error instanceof TeamServiceError) {
        return {
          ok: false as const,
          payload: { error: errorMessage(error, slug), action: actionType },
        };
      }
      throw error;
    }
  };

  return namedAction(request, {
    async addMembersToTeam() {
      // The picker sends user ids (a learner an LMS launch enrolled has no
      // login); `members` (logins) is still taken from a page loaded earlier.
      const { members, userIds } = data as { members?: unknown; userIds?: unknown };

      const picked = userIdList(userIds);
      // One cap for both lists: logins take what the ids leave, and a login
      // of someone an id names is not counted again (read only past the cap).
      let logins = loginList(members);
      if (picked.ids.length > 0 && picked.ids.length + logins.length > MAX_MEMBERS) {
        logins = await loginsNotNamedById(
          logins,
          picked.ids,
          classroom.id,
          classroom.git_organization ?? null
        );
      }
      const room = MAX_MEMBERS - picked.ids.length;
      const named = { logins: logins.slice(0, room), dropped: Math.max(0, logins.length - room) };
      const dropped = picked.dropped + named.dropped;
      const actor = await auditActor(request, gate, 'web:teams.add_members');
      const result = await run(ActionTypes.ADD_TEAM_MEMBER, async () =>
        ClassmojiService.teamAdmin.addTeamMembers({
          classroomId: classroom.id,
          slugOrId: await teamRef(),
          logins: named.logins,
          userIds: picked.ids,
          actor,
        })
      );
      if (!result.ok) return result.payload;

      const {
        succeeded,
        failed,
        providerSkipped,
        providerAdded,
        providerSkippedLogins,
        noGitAccountUserIds,
      } = result.value;
      const displayFailed = toDisplayFailures(failed);
      if (succeeded.length === 0 && failed.length > 0) {
        return {
          error: `Could not add ${failed.length} student(s) to @${slug}.${droppedNote(dropped)}`,
          action: ActionTypes.ADD_TEAM_MEMBER,
          failed: displayFailed,
        };
      }

      const added =
        (failed.length === 0
          ? `Added student(s) to @${slug}.`
          : `Added ${succeeded.length} student(s) to @${slug}. ${failed.length} failed.`) +
        (noGitAccountUserIds.length > 0
          ? ` ${noGitAccountUserIds.length} with no Github or Gitlab account joined the team in Classmoji only.`
          : '') +
        droppedNote(dropped);
      return {
        // Says which logins reached Github when its Github team went partway through.
        success: providerSkipped
          ? `${added} ${teamMembersSkippedNote(providerSkipped, providerSkippedLogins, providerAdded.length)}`
          : added,
        action: ActionTypes.ADD_TEAM_MEMBER,
        failed: displayFailed,
      };
    },

    async removeMemberFromTeam() {
      const { login, userId } = data as { login?: unknown; userId?: unknown };
      if (!isUuid(userId) && typeof login !== 'string') {
        return { error: 'Invalid request.', action: ActionTypes.REMOVE_TEAM_MEMBER };
      }

      const actor = await auditActor(request, gate, 'web:teams.remove_member');
      const result = await run(ActionTypes.REMOVE_TEAM_MEMBER, async () =>
        ClassmojiService.teamAdmin.removeTeamMember({
          classroomId: classroom.id,
          slugOrId: await teamRef(),
          ...(isUuid(userId) ? { userId } : { login: login as string }),
          actor,
        })
      );
      if (!result.ok) return result.payload;

      const who = result.value.login ?? 'the student';
      return {
        success: withSkipNote(`Removed ${who} from @${slug}.`, result.value.providerSkipped),
        action: ActionTypes.REMOVE_TEAM_MEMBER,
      };
    },

    async addTeamTags() {
      // The team comes from the URL, never from the request body — the client
      // used to send the teamId it wanted tagged.
      const { tags } = data as { tags?: string[] };

      const actor = await auditActor(request, gate, 'web:teams.add_tags');
      const result = await run(ActionTypes.ADD_TEAM_TAG, async () =>
        ClassmojiService.teamAdmin.addTeamTags({
          classroomId: classroom.id,
          slugOrId: await teamRef(),
          tagIds: tags ?? [],
          actor,
        })
      );
      if (!result.ok) return result.payload;

      const { added, failed } = result.value;
      if (added.length === 0 && failed.length > 0) {
        return { error: 'Tag could not be added', action: ActionTypes.ADD_TEAM_TAG };
      }

      return {
        success:
          failed.length === 0
            ? 'Tag added successfully'
            : `Added ${added.length} tag(s). ${failed.length} failed.`,
        action: ActionTypes.ADD_TEAM_TAG,
      };
    },

    async removeTeamTag() {
      const { id } = data as { id: string };

      const actor = await auditActor(request, gate, 'web:teams.remove_tag');
      const result = await run(ActionTypes.REMOVE_TEAM_TAG, () =>
        ClassmojiService.teamAdmin.removeTeamTag({
          classroomId: classroom.id,
          teamTagId: id,
          actor,
        })
      );
      if (!result.ok) return result.payload;

      return {
        success: 'Tag removed successfully',
        action: ActionTypes.REMOVE_TEAM_TAG,
      };
    },

    async renameTeam() {
      const { newName } = data as { newName?: string };

      const actor = await auditActor(request, gate, 'web:teams.rename');
      const result = await run(ActionTypes.RENAME_TEAM, async () =>
        ClassmojiService.teamAdmin.renameTeam({
          classroomId: classroom.id,
          slugOrId: await teamRef(),
          newName: newName ?? '',
          actor,
        })
      );
      if (!result.ok) return result.payload;

      const { newSlug, failed, providerSkipped, unchanged } = result.value;

      return {
        success: unchanged
          ? 'The team already has that name; nothing was changed.'
          : providerSkipped
            ? withSkipNote(
                'Renamed the team in Classmoji; its Github team and repositories keep their names.',
                providerSkipped
              )
            : failed.length === 0
              ? `Renamed team to @${newSlug}.`
              : `Renamed team to @${newSlug}. ${failed.length} repo(s) failed to rename.`,
        action: ActionTypes.RENAME_TEAM,
        newSlug,
        failed: toDisplayFailures(failed),
      };
    },
  });
};
