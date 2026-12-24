import getPrisma from '@classmoji/database';
import { parseGitlabId, studentsWithoutGit } from '@classmoji/utils';
import { normalizeEmail } from '@classmoji/utils/email';
import { appUrl, escapeVars, inviteLandingUrl } from '../emails/escape.ts';
import * as classroomService from './classroom.service.ts';
import * as classroomInviteService from './classroomInvite.service.ts';
import {
  NO_SERVICE_AUDIT,
  addServiceAudit,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
import { LaunchOnlyRefusal } from './launchOnly.ts';
import { liftBlockInTx, recordLift } from './ltiBlock.service.ts';

export interface RosterStudentInput {
  email: string;
  name?: string;
}

export interface RosterEmail {
  payload: {
    to: string;
    template: {
      id: 'roster-added' | 'roster-invited' | 'roster-invited-email';
      variables: Record<string, string | number>;
    };
  };
}

export interface AddStudentsResult {
  /** Existing users newly enrolled by this call. */
  addedExistingUsers: number;
  invitedNewUsers: number;
  /**
   * Addresses (as the caller typed them) of users who were already students in
   * this classroom: nothing is written or sent for them, and they are not
   * counted in `addedExistingUsers`.
   */
  alreadyEnrolled: string[];
  /**
   * Addresses (as the caller typed them) that are not deliverable addresses:
   * nothing is written or sent for them. Resend refuses a whole batch over one
   * such `to`, so letting one through would cost every other student their
   * email.
   */
  invalid: string[];
  /**
   * Composed notification emails for the CALLER to send. Services must not
   * import @classmoji/tasks (tasks already depends on services — importing it
   * here would be circular), so email composition lives here but the trigger
   * stays with the caller (web route / MCP tool).
   */
  emails: RosterEmail[];
  /**
   * Gitlab: students enrolled already active (they have a Gitlab account on
   * the classroom's instance), whose projects the CALLER should now create by
   * triggering `activate_membership` with each entry.
   */
  activations: Array<{ login: string; gitOrganizationId: string }>;
  /**
   * The rows this call owed: the roster row (none when it enrolled and invited
   * nobody) and one per student whose removal block it lifted.
   */
  audit: ServiceAudit;
}

/**
 * Add students to a classroom roster by email (bulk). Existing platform users
 * are enrolled directly (a STUDENT membership with has_accepted_invite=false,
 * pending their GitHub org invite; on Gitlab, active right away when they
 * already have Gitlab, see `activations`); unknown emails get a ClassroomInvite row.
 * Users who are already students here are left alone and reported in
 * `alreadyEnrolled` (no email, no activation, not counted as added).
 *
 * The memberships and the invites are written in ONE transaction: either both
 * land or neither does, so a failed invite write can no longer leave students
 * enrolled with no invites, no audit row and no emails. Once they commit, the
 * add is recorded for `actor` (STUDENT_ROSTER, CREATE, with the counts), so
 * it is in the log before the caller sends any email; a call that enrolled
 * and invited nobody records nothing. Emails and activations are the caller's
 * job, after this resolves.
 * Shared by the web "Add Students" action and the MCP roster_add_student tool
 * so both take one code path.
 *
 * Adding a student back lifts their removal block in this classroom
 * (`ltiBlock`): every existing user the call names, enrolled now or already,
 * in the same transaction, recorded for `actor` once it commits. An account
 * an LTI launch made (launch-only) is refused with `LaunchOnlyRefusal`, before
 * anything is written.
 *
 * Does NOT touch GitHub or provision repos — activation stays student-driven
 * (self-join / member_added webhook → activate_membership).
 */
export const addStudents = async ({
  classroomId,
  students,
  signInvite,
  actor,
}: {
  classroomId: string;
  students: RosterStudentInput[];
  /** Who the add is recorded for; null records nothing. */
  actor: AuditActor | null;
  /**
   * Mints the signed token the invite link carries for an address. Injected
   * because signing lives in @classmoji/auth, which depends on this package.
   */
  signInvite: (email: string) => string;
}): Promise<AddStudentsResult> => {
  const classroom = await classroomService.findById(classroomId);
  if (!classroom) {
    throw new Error(`[roster] classroom ${classroomId} not found`);
  }

  // Every address is trimmed and lower-cased (how user emails are stored), and
  // one that is not deliverable is refused here, whoever called: the web form
  // and the MCP schema check too, but this is the write.
  const invalid: string[] = [];
  const validStudents: Array<RosterStudentInput & { typed: string }> = [];
  for (const student of students) {
    const email = normalizeEmail(student.email);
    if (email) validStudents.push({ ...student, email, typed: student.email });
    else invalid.push(student.email);
  }

  // One entry per address: the same student listed twice (in any casing) is
  // one student, enrolled, counted and emailed once.
  const seen = new Set<string>();
  const uniqueStudents = validStudents.filter(s => {
    if (seen.has(s.email)) return false;
    seen.add(s.email);
    return true;
  });

  const emails = uniqueStudents.map(s => s.email);
  const existingUsers = await getPrisma().user.findMany({
    // Only a verified address identifies a person; an unverified one gets an
    // invite like any unknown address, claimed once they verify it.
    where: { email: { in: emails }, emailVerified: true },
    select: { id: true, email: true, name: true, lti_created_at: true },
  });
  if (existingUsers.some(user => user.lti_created_at != null)) throw new LaunchOnlyRefusal();

  // Gitlab has no org invite to accept: a student who already has a Gitlab
  // account on this classroom's instance is enrolled active, and their
  // projects are created now. Anyone else activates on their first Gitlab
  // sign-in (select-organization).
  const org = classroom.git_organization;
  // Users with a Gitlab account on this classroom's instance, by id → their
  // Gitlab username (what activation looks them up by).
  const readyOnGitLab = new Map<string, string>();
  // Not where students need no git account: joining is their decision (they
  // click Accept), and nothing is activated on Gitlab for them.
  if (org?.provider === 'GITLAB' && existingUsers.length > 0 && !studentsWithoutGit(classroom)) {
    const instanceId = org.gitlab_instance_id ?? null;
    const accounts = await getPrisma().account.findMany({
      where: { user_id: { in: existingUsers.map(u => u.id) }, provider_id: 'gitlab' },
      select: { user_id: true, account_id: true, username: true },
    });
    for (const account of accounts) {
      if (account.username && parseGitlabId(account.account_id).instanceId === instanceId) {
        readyOnGitLab.set(account.user_id, account.username);
      }
    }
  }
  const existingByEmail = new Map(existingUsers.map(u => [(u.email ?? '').toLowerCase(), u]));

  const toAddDirectly: Array<
    (typeof uniqueStudents)[number] & { userId: string; userName: string | null }
  > = [];
  const toInvite: typeof uniqueStudents = [];
  for (const student of uniqueStudents) {
    const existing = existingByEmail.get(student.email.toLowerCase());
    if (existing) {
      toAddDirectly.push({
        ...student,
        userId: existing.id,
        userName: existing.name,
      });
    } else {
      toInvite.push(student);
    }
  }

  const invites = toInvite.map(student => ({
    school_email: student.email,
    classroom_id: classroomId,
    // `name` is optional for the MCP caller but the column is NOT NULL.
    student_name: student.name ?? '',
  }));

  // Memberships and invites commit together (#372). Only the rows this call
  // actually inserted count as newly enrolled: a student already here, or one
  // a concurrent add enrolled first, is skipped by the unique key and is
  // neither re-enrolled, re-emailed nor re-counted.
  const { insertedUserIds, lifted } = await getPrisma().$transaction(async tx => {
    // The removal block first, under the locks a launch's enrolment takes,
    // before any membership row is written (the launch takes them in that
    // order too). Users in a fixed order, so two adds never wait on each other.
    const lifted: Array<{ userId: string; rows: number }> = [];
    for (const userId of [...new Set(toAddDirectly.map(s => s.userId))].sort()) {
      const rows = await liftBlockInTx(tx, classroomId, userId);
      if (rows > 0) lifted.push({ userId, rows });
    }
    let inserted = new Set<string>();
    if (toAddDirectly.length > 0) {
      const rows = await tx.classroomMembership.createManyAndReturn({
        data: toAddDirectly.map(student => ({
          classroom_id: classroomId,
          user_id: student.userId,
          role: 'STUDENT' as const,
          has_accepted_invite: readyOnGitLab.has(student.userId),
        })),
        skipDuplicates: true,
        select: { user_id: true },
      });
      inserted = new Set(rows.map(row => row.user_id));
    }
    if (invites.length > 0) {
      await classroomInviteService.createManyInvites(invites, tx);
    }
    return { insertedUserIds: inserted, lifted };
  });

  const newlyEnrolled = toAddDirectly.filter(s => insertedUserIds.has(s.userId));
  const alreadyEnrolled = toAddDirectly
    .filter(s => !insertedUserIds.has(s.userId))
    .map(s => s.typed);

  const emailsOut: RosterEmail[] = [];
  const activations: AddStudentsResult['activations'] = [];

  // Existing users just enrolled. On Github they still need to accept the
  // org invite; on Gitlab they are active if they already have Gitlab.
  for (const student of newlyEnrolled) {
    const gitlabUsername = readyOnGitLab.get(student.userId);
    if (org && gitlabUsername) {
      activations.push({ login: gitlabUsername, gitOrganizationId: org.id });
    }
    emailsOut.push({
      payload: {
        to: student.email,
        template: {
          id: 'roster-added',
          // Names and classroom titles are user-authored, and Resend injects
          // variables raw, so escape before they reach the template.
          variables: escapeVars({
            STUDENT_NAME: student.userName || student.name || 'there',
            CLASSROOM_NAME: classroom.name,
            APP_URL: appUrl(),
          }),
        },
      },
    });
  }

  // Unknown emails were invited above (claimed when they register). Where
  // students need no git account they sign in with their email, so they get
  // the template that says so, with no provider to name.
  const emailOnly = studentsWithoutGit(classroom);
  for (const student of toInvite) {
    emailsOut.push({
      payload: {
        to: student.email,
        template: {
          id: emailOnly ? 'roster-invited-email' : 'roster-invited',
          // `student.name` is optional and teacher-typed: it previously
          // rendered "Hi undefined!" when omitted, and was never escaped.
          variables: escapeVars({
            STUDENT_NAME: student.name || 'there',
            CLASSROOM_NAME: classroom.name,
            ...(emailOnly
              ? {}
              : {
                  PROVIDER_LABEL:
                    classroom.git_organization?.provider === 'GITLAB' ? 'Gitlab' : 'Github',
                }),
            // Carries a signed token for the invited address, which sign-up
            // accepts as proof of it: the link used to be the same for
            // everyone, and students retyping a different address at
            // registration never got their invite.
            APP_URL: inviteLandingUrl(signInvite(student.email)),
          }),
        },
      },
    });
  }

  const audit =
    newlyEnrolled.length + toInvite.length > 0
      ? await recordForActor(actor, {
          classroomId,
          resourceType: 'STUDENT_ROSTER',
          action: 'CREATE',
          data: {
            added: newlyEnrolled.length,
            invited: toInvite.length,
            already_enrolled: alreadyEnrolled.length,
            invalid: invalid.length,
          },
        })
      : NO_SERVICE_AUDIT;
  let owed = audit;
  for (const { userId, rows } of lifted) {
    owed = addServiceAudit(owed, await recordLift(actor, { classroomId, userId, rows }));
  }

  return {
    addedExistingUsers: newlyEnrolled.length,
    invitedNewUsers: toInvite.length,
    alreadyEnrolled,
    invalid,
    emails: emailsOut,
    activations,
    audit: owed,
  };
};
