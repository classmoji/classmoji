import { Outlet, useNavigate, useParams } from 'react-router';
import { namedAction } from '~/utils/namedAction.server';
import invariant from 'tiny-invariant';
import { tasks } from '@trigger.dev/sdk';
import { useState, useMemo, useId } from 'react';
import { LinkOutlined } from '@ant-design/icons';
import { IconPlus } from '@tabler/icons-react';

import { Button } from '@classmoji/ui-components';
import { buildRemoveUserPayload, ClassmojiService } from '@classmoji/services';
import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import { gitUsername, studentsWithoutGit } from '@classmoji/utils';
import { hasCourseLink } from '@classmoji/services/lti-gradebook';
import StudentsTable from './StudentsTable';
import InviteLinkModal from './InviteLinkModal';
import RemovedStudents from './RemovedStudents';
import { ActionTypes } from '~/constants';
import { addClassroomAuditLog, waitForRunCompletion } from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import {
  requireClassroomAdmin,
  requireClassroomTeachingTeam,
  assertClassroomMutationAllowed,
} from '~/utils/routeAuth.server';
import { SearchInput, PageTitle } from '~/components';
import { pickOwnerOnlyContactFields } from '~/utils/studentFields.server';
import type { Route } from './+types/route';
import { classroomForClient } from '~/utils/classroomForClient';
import { recordView } from '~/utils/viewAudit.server';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';
import {
  LtiPairingRefusal,
  UNDO_NOT_ACCEPTED_TEXT,
  undoPairingRefusal,
} from '@classmoji/services/lti-pairing';

/**
 * A roster row as it leaves the loader.
 *
 * The contact and grade fields are OPTIONAL because they are only included for
 * an OWNER (see the loader). Typing them as optional — rather than sending
 * nulls — is what lets the payload omit the keys entirely for other staff.
 */
interface RosterStudent {
  id: string;
  name: string | null;
  login: string | null;
  image: string | null;
  /** UserThumbnailView reads `avatar_url`; the User model calls it `image`. */
  avatar_url: string | null;
  is_grader: boolean;
  has_accepted_invite: boolean;
  email?: string | null;
  school_id?: string | null;
  letter_grade?: string | null;
  comment?: string | null;
}

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  // Reading the roster is a teaching-team right: OWNER, TEACHER and ASSISTANT
  // all need to know who is in the class. The MUTATIONS in this route stay
  // OWNER-only and carry their own gate — see the action below.
  const { classroom, membership, userId } = await requireClassroomTeachingTeam(request, classSlug, {
    resourceType: 'STUDENT_ROSTER',
    action: 'view_roster',
  });

  // Real students only: the creator's test student ("Student view") is not
  // on the roster.

  const students = await ClassmojiService.classroomMembership.findUsersByRole(
    classroom.id,
    'STUDENT',
    { is_test_student: false }
  );
  invariant(students, 'Error fetching students');

  const invitations = await ClassmojiService.classroomInvite.findInvitesByClassroomId(classroom.id);

  // Contact details (email, school_id) and the membership grade
  // fields (letter_grade, comment) are OWNER-only, matching the MCP roster
  // resource. Non-OWNER staff get identity + status only, and the split is done
  // HERE, server-side: the fields are never serialized into the page, so there
  // is nothing for the client to hide.
  // `membership.role` is the caller's HIGHEST role in this classroom —
  // assertClassroomAccess resolves it in privilege order, so an owner who also
  // holds another role here still resolves as OWNER.
  const isRealOwner = membership?.role === 'OWNER';

  // This same loader serves /assistant/:class/students and
  // /teacher/:class/students, which is where an owner lands when they use
  // "Preview as". A preview that still showed them owner-only columns would
  // answer the wrong question — the control exists to show what that role
  // actually sees.
  const isAdminPrefix = new URL(request.url).pathname.startsWith('/admin/');

  // NARROWING ONLY, and it must stay that way: this can remove fields from a
  // response, never add them. A non-owner is not an owner on any prefix, so the
  // `isRealOwner &&` conjunct is what guarantees that — the prefix can only
  // subtract from what the role already allowed. (Pinned by the preview test in
  // __tests__/studentsRoster.test.ts.)
  const isOwner = isRealOwner && isAdminPrefix;

  // Whether the viewer may MUTATE the roster from this page. The /assistant and
  // /teacher routes export no `action` and have no nested detail route, so an
  // owner on those prefixes would otherwise be shown controls that post to a
  // route with no action (405) and a View button pointing at a route that does
  // not exist (404). Only the /admin prefix carries the mutations.
  const canManage = isOwner;

  const rosterStudents: RosterStudent[] = students.map(s => {
    return {
      id: s.id,
      name: s.name,
      login: s.login,
      image: s.image,
      avatar_url: s.image,
      is_grader: s.is_grader,
      has_accepted_invite: s.has_accepted_invite,
      ...pickOwnerOnlyContactFields(s, isOwner),
      // The membership grade fields are gated HERE rather than in the shared
      // helper: they are OWNER-only on this roster, but they are the whole point
      // of the gradebook, which serves them to a TEACHER too. Only the contact
      // pair is a policy the two screens share.
      // Never the owner's own row (an owner also enrolled): the note about them and
      // their override are not theirs to read.
      ...(isOwner
        ? s.id === userId
          ? { letter_grade: null, comment: null }
          : { letter_grade: s.letter_grade, comment: s.comment }
        : {}),
    };
  });

  // Is anyone actually reachable at each invited address? An invite whose
  // address belongs to no account at all is the shape of a typo, or of a student
  // who signed up with a different address — and until now it looked exactly
  // like an invite that is merely waiting, which is how one sat unnoticed in
  // production for six days (#307). Owner-only, like the address itself.
  const registeredEmails = isOwner
    ? await ClassmojiService.user.findRegisteredEmails(invitations.map(inv => inv.school_email))
    : new Set<string>();

  // Pending invites are shaped the same way: an invite's school_email is a
  // contact field, so only an OWNER receives it.
  const rosterInvitations = invitations.map(inv => ({
    id: inv.id,
    student_name: inv.student_name,
    ...(isOwner
      ? {
          school_email: inv.school_email,
          has_account: registeredEmails.has(inv.school_email.trim().toLowerCase()),
          invited_at: inv.created_at,
        }
      : {}),
  }));

  // The invite link's code is as good as an invitation, so only the people
  // who may manage the roster receive it.
  const joinLink = canManage ? await ClassmojiService.joinLink.getJoinLink(classroom.id) : null;

  // Students a removal blocked from joining again (a member of the teaching
  // team included, `staff`): the OWNER's list (with "Let back in"), never
  // another role's or another prefix's.
  const removedStudents = canManage
    ? (await ClassmojiService.ltiBlock.listBlockedForOwner(classroom.id)).map(r => ({
        userId: r.userId,
        name: r.name,
        image: r.image,
        removedAt: r.removedAt.toISOString(),
        hasMembership: r.hasMembership,
        staff: r.staff,
      }))
    : [];
  // What "Removed students" says of the LMS side, only in a class linked to one.
  const lmsLinked = removedStudents.length > 0 && (await hasCourseLink(classroom.id));

  // Students whose LMS link the OWNER may undo here (a class whose LMS
  // learners sign in with their Classmoji account): the OWNER's, on /admin.
  const undoableLinks = canManage
    ? [...(await ClassmojiService.ltiPairing.undoableUserIds(classroom.id))]
    : [];

  // The roster is other people's data: one VIEW row per load (the MCP's
  // get_roster row, STUDENT_ROSTER).
  await recordView(
    request,
    { userId, classroom, membership },
    {
      resourceType: 'STUDENT_ROSTER',
      tool: 'web:students.view',
      data: {
        count: students.length,
        ...(canManage ? { removed: removedStudents.length } : {}),
      },
    }
  );

  return {
    students: rosterStudents,
    classroom: classroomForClient(classroom),
    invitations: rosterInvitations,
    isOwner,
    canManage,
    joinLink,
    removedStudents,
    lmsLinked,
    undoableLinks,
  };
};

const StudentsScreen = ({ loaderData }: Route.ComponentProps) => {
  const {
    students,
    classroom,
    invitations,
    isOwner,
    canManage,
    joinLink,
    removedStudents,
    lmsLinked,
    undoableLinks,
  } = loaderData;
  const [inviteLinkOpen, setInviteLinkOpen] = useState(false);
  const isGitLab = classroom.git_organization?.provider === 'GITLAB';
  const noGit = studentsWithoutGit(classroom);
  const { class: classSlug } = useParams();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const searchHintId = useId();
  // Merge students and invitations into unified list
  const allStudents = useMemo(() => {
    const inviteList = invitations.map(inv => ({
      id: inv.id,
      name: inv.student_name,
      // Present for an OWNER only — the loader omits it for other staff.
      email: inv.school_email,
      _hasAccount: inv.has_account,
      _invitedAt: inv.invited_at,
      school_id: null,
      login: 'pending-invite',
      has_accepted_invite: false,
      // No account yet. Github classes show Github's mark; a Gitlab class,
      // or one whose students need no git account, shows the person's initial instead (see UserThumbnailView).
      avatar_url: isGitLab || noGit ? null : 'https://github.com/github.png?size=460',
      _isInvite: true,
    }));
    return [...students, ...inviteList];
  }, [students, invitations, isGitLab, noGit]);

  // Search over the fields the row actually carries. Name and login are always
  // present; the contact fields exist only in an OWNER's payload, so they widen
  // the search for an owner and are simply absent for other staff — which is
  // why the hint under the field only names them for an owner.
  const filteredStudents = !query
    ? allStudents
    : allStudents.filter(student => {
        const q = query.toLowerCase();
        const row = student as Record<string, unknown>;
        const haystack = [student.name, student.login, row.email, row.school_id];
        return haystack.some(field => typeof field === 'string' && field.toLowerCase().includes(q));
      });

  return (
    <div className="min-h-full relative">
      <Outlet />
      <div className="flex flex-col gap-3 mt-2 mb-4 sm:flex-row sm:items-start sm:justify-between">
        <PageTitle className="sm:leading-8">Students</PageTitle>

        {/* items-start keeps the button level with the input, not the input + hint. */}
        <div className="flex flex-wrap items-start gap-3 w-full sm:w-auto">
          <div className="flex flex-col gap-1 w-full sm:w-[340px]">
            <SearchInput
              query={query}
              setQuery={setQuery}
              placeholder="Search students"
              ariaLabel="Search students"
              describedBy={searchHintId}
              className="w-full [&_input::placeholder]:text-ink-2!"
            />
            {/* The hint names only the fields this viewer's payload carries. */}
            <span id={searchHintId} className="text-xs text-ink-2 pl-0.5">
              {noGit
                ? isOwner
                  ? 'Name, email or student ID'
                  : 'Name'
                : isOwner
                  ? 'Name, login, email or student ID'
                  : 'Name or login'}
            </span>
          </div>

          {canManage && joinLink && (
            <Button onClick={() => setInviteLinkOpen(true)}>
              <LinkOutlined />
              Invite link
            </Button>
          )}

          {canManage && (
            <Button onClick={() => navigate(`/admin/${classSlug}/students/add`)} variant="primary">
              <IconPlus size={16} />
              Add students
            </Button>
          )}
        </div>
      </div>

      {canManage && joinLink && (
        <InviteLinkModal
          open={inviteLinkOpen}
          onClose={() => setInviteLinkOpen(false)}
          joinLink={joinLink}
          isGitLab={isGitLab}
          noGit={noGit}
        />
      )}

      <StudentsTable
        students={filteredStudents}
        classroom={classroom}
        query={query}
        isOwner={isOwner}
        canManage={canManage}
        undoableLinks={undoableLinks}
        blockedUserIds={removedStudents.map(r => r.userId)}
      />

      {canManage && removedStudents.length > 0 && (
        <RemovedStudents
          students={removedStudents}
          lmsLinked={lmsLinked}
          inviteLinkOn={joinLink?.enabled ?? false}
        />
      )}
    </div>
  );
};

/**
 * A member of the teaching team removed as a student: what the removal block
 * means for them (it takes effect once their staff role goes).
 */
const STAFF_ROLE_STAYS =
  "Their teaching-team role stays; once it goes, they can't rejoin as a student until " +
  'you let them back in.';

/** A removal that failed or may not have run: the block written before it stays. */
const STILL_BLOCKED =
  'Launches from the LMS and the class invite link stay blocked for this student until you ' +
  'remove them again or let them back in.';

export const action = async ({ request, params }: Route.ActionArgs) => {
  const classSlug = params.class!;

  // OWNER-only, deliberately narrower than the loader above: removing a student
  // and revoking an invite are owner operations. This gate is the action's own —
  // widening the roster read must never widen these.
  const gate = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'STUDENT_ROSTER',
    action: 'remove_student',
  });
  const { userId, classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.students'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();

  /**
   * "Undo LMS link" and "Undo and remove": the OWNER's undo of a student's
   * pairing in this classroom (the LTI pairing service; MCP
   * `lti_pairing_undo`). Never under View as; an OWNER whose invite is not
   * accepted is refused (recorded as `role`). Not limited to platform admins
   * while `LTI_ADMINS_ONLY` is on, as the LTI setup is: it is the remedy for a wrong link,
   * and pairings exist only where a platform admin approved the course link.
   * The service records the undo (and, with remove, the block) for this
   * owner; the removal run records the removal.
   */
  const undoLink = async (remove: boolean) => {
    const intent = remove ? 'UNDO_LTI_LINK_REMOVE' : 'UNDO_LTI_LINK';
    if (gate.impersonatedBy) {
      await recordRefusal(
        request,
        { userId, classroom, role: membership?.role, impersonatedBy: gate.impersonatedBy },
        { tool: 'web:admin.students', reason: 'impersonating' }
      );
      return { action: intent, error: "LMS links can't be undone while viewing as another user." };
    }
    if (undoPairingRefusal(membership)) {
      await recordRefusal(
        request,
        { userId, classroom, role: membership?.role },
        { tool: 'web:admin.students', reason: 'role' }
      );
      return { action: intent, error: UNDO_NOT_ACCEPTED_TEXT };
    }
    let result: Awaited<ReturnType<typeof ClassmojiService.ltiPairing.undoPairing>>;
    try {
      result = await ClassmojiService.ltiPairing.undoPairing({
        classroomId: classroom.id,
        userId: typeof data.userId === 'string' ? data.userId : '',
        actor: await auditActor(
          request,
          gate,
          remove ? 'web:students.undo_lti_link_remove' : 'web:students.undo_lti_link'
        ),
        remove,
      });
    } catch (error: unknown) {
      if (error instanceof LtiPairingRefusal) {
        if (error.code === 'not_classmoji_mode') {
          await recordRefusal(
            request,
            { userId, classroom, role: membership?.role },
            { tool: 'web:admin.students', reason: 'feature_off' }
          );
        }
        return { action: intent, error: error.message };
      }
      console.error('undoLtiLink failed:', error);
      return { action: intent, error: 'Could not undo the LMS link. Please try again.' };
    }
    if (!result.removal) {
      return {
        action: intent,
        success: 'LMS link undone. Their next launch from the LMS asks them to link an account.',
      };
    }
    // A member of the teaching team keeps their staff role: the block waits on it.
    const stillBlocked = ' ' + (result.staff ? STAFF_ROLE_STAYS : STILL_BLOCKED);
    if ('error' in result.removal) {
      return {
        action: intent,
        error:
          result.removal.error === 'timed_out'
            ? 'The LMS link was undone, but the removal may or may not have started. Reload to ' +
              'see whether the student is still enrolled.' +
              stillBlocked
            : 'The LMS link was undone, but the removal did not start.' + stillBlocked,
      };
    }
    try {
      await waitForRunCompletion(result.removal.runId);
    } catch (error: unknown) {
      console.error('undoLtiLinkAndRemove: the removal run failed:', error);
      return {
        action: intent,
        error: 'The LMS link was undone, but the removal did not finish.' + stillBlocked,
      };
    }
    return {
      action: intent,
      success: result.staff
        ? 'LMS link undone and removed as a student. ' + STAFF_ROLE_STAYS
        : 'LMS link undone and student removed',
    };
  };

  return namedAction(request, {
    async removeStudent() {
      try {
        // The student is resolved here, never taken from the request: they must
        // be a STUDENT in this classroom. The payload is built field by field
        // (buildRemoveUserPayload) so the classroom's settings and the
        // student's contact details stay out of the stored run.
        const membership = await ClassmojiService.classroomMembership.findByClassroomAndUser(
          classroom.id,
          String(data.user?.id ?? ''),
          'STUDENT'
        );
        if (!membership?.user) {
          return { error: 'Student not found in this classroom', action: ActionTypes.REMOVE_USER };
        }
        const identity = await getPrisma().user.findUnique({
          where: { id: membership.user.id },
          select: GIT_IDENTITY,
        });
        // The removal block first, in this request: LMS launches into this
        // class stop re-enrolling the student before the run deletes the
        // membership. No block, no removal. The block write refuses the
        // owner's student view (`studentRemovalKind`), before anything is
        // written. For a member of the teaching team (`staff`) only the
        // STUDENT row goes: their staff role stays, and the block waits on it.
        const actor = await auditActor(request, gate, 'web:students.remove');
        let block: { written: number; staff: boolean };
        try {
          block = await ClassmojiService.ltiBlock.writeBlockForRemoval(getPrisma(), {
            classroomId: classroom.id,
            userId: membership.user.id,
            writtenBy: userId,
          });
        } catch (error: unknown) {
          if (error instanceof ClassmojiService.ltiBlock.StudentRemovalRefusal) {
            return { action: ActionTypes.REMOVE_USER, error: error.message };
          }
          console.error('removeStudent: writing the removal block failed:', error);
          return {
            action: ActionTypes.REMOVE_USER,
            error: 'The student was not removed: the removal could not be saved. Please try again.',
          };
        }
        // The block is on record before the run starts, whatever the run does:
        // a run that fails leaves it in place (it is not rolled back, since a
        // run reported failed may still have removed the student's access).
        await ClassmojiService.ltiBlock.recordBlockWrite(actor, {
          classroomId: classroom.id,
          userId: membership.user.id,
          rows: block.written,
        });
        try {
          const run = await tasks.trigger('remove_user_from_organization', {
            payload: buildRemoveUserPayload({
              user: {
                id: membership.user.id,
                login: gitUsername(identity, classroom.git_organization?.provider),
                has_accepted_invite: membership.has_accepted_invite,
              },
              classroom,
              role: 'STUDENT',
              // The run records the removal (STUDENT_ROSTER, DELETE) for this
              // owner once it has deleted the membership; a failed run records
              // nothing.
              auditActor: actor,
            }),
          });
          await waitForRunCompletion(run.id);
        } catch (error: unknown) {
          console.error('removeStudent: the removal run failed:', error);
          return {
            action: ActionTypes.REMOVE_USER,
            error:
              'The removal did not finish. Please try again. ' +
              (block.staff ? STAFF_ROLE_STAYS : STILL_BLOCKED),
          };
        }

        return {
          success: block.staff ? 'Removed as a student. ' + STAFF_ROLE_STAYS : 'Removed student',
          action: ActionTypes.REMOVE_USER,
        };
      } catch (error: unknown) {
        console.error('removeStudent failed:', error);
        return {
          action: ActionTypes.REMOVE_USER,
          error: 'Failed to remove student. Please try again.',
        };
      }
    },

    async updateJoinLink() {
      const enabled = typeof data.enabled === 'boolean' ? data.enabled : undefined;
      const reset = data.reset === true;
      if (enabled === undefined && !reset) {
        return { error: 'Nothing to change.' };
      }
      let joinLink: Awaited<ReturnType<typeof ClassmojiService.joinLink.updateJoinLink>>;
      try {
        joinLink = await ClassmojiService.joinLink.updateJoinLink(classroom.id, {
          enabled,
          reset,
        });
      } catch (error: unknown) {
        console.error('updateJoinLink failed:', error);
        return { error: 'Could not update the invite link. Please try again.' };
      }
      // Recorded only when the write changed something (the service read the
      // stored state under the row's lock): saving the switch as it already
      // was writes no row. A failed audit write is reported (`audit_miss`),
      // not as a failed change. The code itself stays out of the row: it is
      // a credential.
      if (joinLink.changed) {
        await addClassroomAuditLog({
          request,
          classroomId: classroom.id,
          userId,
          role: membership!.role,
          action: 'UPDATE',
          resourceType: 'CLASSROOM_JOIN_LINK',
          resourceId: classroom.id,
          metadata: { tool: 'web:roster.join_link', enabled: joinLink.enabled, reset },
        });
      }
      return { joinLink: { enabled: joinLink.enabled, code: joinLink.code } };
    },

    async liftBlock() {
      // Letting a removed student back in is the owner's own decision: never
      // made by a platform admin viewing as them.
      if (gate.impersonatedBy) {
        await recordRefusal(
          request,
          { userId, classroom, role: membership?.role, impersonatedBy: gate.impersonatedBy },
          { tool: 'web:admin.students', reason: 'impersonating' }
        );
        return {
          action: 'LIFT_BLOCK',
          error: "Removed students can't be let back in while viewing as another user.",
        };
      }
      let lifted: number;
      try {
        // Scoped to this classroom: any other user id, or a student with no
        // block here, deletes nothing. The service records the lift for this
        // owner once the rows are deleted.
        const result = await ClassmojiService.ltiBlock.liftBlock({
          classroomId: classroom.id,
          userId: typeof data.userId === 'string' ? data.userId : '',
          actor: await auditActor(request, gate, 'web:students.lift_block'),
        });
        lifted = result.lifted;
      } catch (error: unknown) {
        console.error('liftBlock failed:', error);
        return { action: 'LIFT_BLOCK', error: 'Could not let them back in. Please try again.' };
      }
      if (lifted === 0) {
        return { action: 'LIFT_BLOCK', error: 'That student is not on the removed list.' };
      }
      return {
        action: 'LIFT_BLOCK',
        success: 'They can join this class again.',
      };
    },

    async undoLtiLink() {
      return undoLink(false);
    },

    async undoLtiLinkAndRemove() {
      return undoLink(true);
    },

    async revokeInvite() {
      let revoked: boolean;
      try {
        // Only an invite of this classroom is deleted; any other id deletes
        // nothing and is answered as not found.
        // The service records the revoke for this owner once the invite is
        // deleted; an id that deletes nothing records nothing.
        const result = await ClassmojiService.classroomInvite.deleteInviteInClassroom(
          classroom.id,
          data.inviteId,
          await auditActor(request, gate, 'web:roster.revoke_invite')
        );
        revoked = result.deleted;
      } catch (error: unknown) {
        console.error('revokeInvite failed:', error);
        return {
          action: 'REVOKE_INVITE',
          error: 'Failed to revoke invite. Please try again.',
        };
      }
      if (!revoked) {
        return { action: 'REVOKE_INVITE', error: 'That invite was not found in this class.' };
      }

      return {
        success: 'Invite revoked',
        action: 'REVOKE_INVITE',
      };
    },
  });
};

export default StudentsScreen;
