/**
 * `roster` + `teams` — classmoji://{org}/{slug}/roster, …/teams.
 *
 * roster (TEACHING TEAM, with OWNER-only contact fields and OWNER + TEACHER
 * grade fields):
 *   The web's roster route (admin.$class.students) READS at the teaching-team
 *   tier: identity plus the grader/invite flags for the whole teaching team,
 *   with contact PII (`email`, `school_id`) added for an OWNER alone. Its
 *   MUTATIONS stay OWNER-only and carry their own gate.
 *
 *   The membership grade fields (`letter_grade`, the letter override, and
 *   `comment`, the private staff note) go to an OWNER and a TEACHER, never an
 *   ASSISTANT: the web shows them to exactly those two roles on the gradebook
 *   (admin.$class.grades, its Override column and feedback modal) and on the
 *   student report (admin.$class.students_.$login), both requireClassroomStaff
 *   and served at /teacher too, and MCP student_grade_update writes them at
 *   that tier. The MCP has no gradebook read, so this is where they are read.
 *   The web roster page shows them to an OWNER only; it is a narrower screen
 *   of the same data, not a stricter rule.
 *
 *   Identity alone was never the sensitive part: the web already exposes every
 *   student's identity to the whole teaching team through the grading routes
 *   (assistant.$class_.grading → gitRepoAssignment.findByClassroomId includes
 *   git_repo.student).
 *
 *   There is deliberately no student-facing roster (nothing to mirror).
 *
 *   `removed_students` (OWNER only, as on the web's Students page): the
 *   students whose removal blocks their way back in (LMS launches and the
 *   class invite link, `ltiBlock`), each with whether they are still enrolled
 *   (a removal not finished) and `on_teaching_team` (a staff row there holds
 *   the block off until it goes). roster_block_lift lets one back in.
 *
 *   Paged, since an LMS course can enrol thousands: at most `limit` students
 *   (ROSTER_PAGE_DEFAULT, at most ROSTER_PAGE_MAX) in user id order, after
 *   the `cursor` (the previous page's `next_cursor`, a user id), read with a
 *   keyset in the query. `count` is the classroom's total; `next_cursor` is
 *   null on the last page; `removed_students` comes with the first page only.
 *   The resource reads the first page; get_roster takes `cursor` and `limit`.
 *
 *   `lms_linked` (OWNER only, as on the web's Students page): whether the
 *   student's LMS link in a Classmoji-accounts class can be undone
 *   (`ltiPairing.undoableUserIds`, lti_pairing_undo).
 *
 * teams (any member):
 *   Web reality: admin.$class.teams (OWNER) returns members in the staff
 *   view of a user (id, name, avatar, email, school id); the student team view (student.$class.repos_.$repo.team) narrows to
 *   {id,name,login,provider_id}. Mirror the narrow select for everyone.
 *   Tiers: the teaching team sees every team in the classroom; a STUDENT sees
 *   the teams they are a member of, and only those. The web has no
 *   classroom-wide team list for students, so own-teams-only is the closest
 *   mirror. It does show a student teams they have not joined in one place —
 *   the self-formed team flow (student.$class.repos_.$repo.team) — but that
 *   scopes its candidates by TAG through team.findByTagId and never reads this
 *   resource, so it is unaffected.
 */

import { ClassmojiService } from '@classmoji/services';
import { learnerNamerFor } from '@classmoji/services/learner-name';
import { isRepoSetUp } from '@classmoji/utils';
import type { ResourceDefinition } from '../mcp/registry.ts';
import { MEMBER, TEACHING_TEAM, classroomCtx, isStaff, publicUser } from './shape.ts';

interface RosterRow {
  id: string;
  name?: string | null;
  login?: string | null;
  image?: string | null;
  email?: string | null;
  school_id?: string | null;
  is_grader: boolean;
  has_accepted_invite: boolean;
  letter_grade?: string | null;
  comment?: string | null;
}

/** Students per roster page, unless the caller asks for fewer or more. */
export const ROSTER_PAGE_DEFAULT = 200;
/** The most students one roster page holds. */
export const ROSTER_PAGE_MAX = 500;

/** The page size a `limit` variable asks for, within 1…ROSTER_PAGE_MAX. */
const pageSize = (limit: string | undefined): number => {
  const n = Number(limit);
  return Number.isInteger(n) && n > 0 ? Math.min(n, ROSTER_PAGE_MAX) : ROSTER_PAGE_DEFAULT;
};

export const rosterResource: ResourceDefinition = {
  name: 'roster',
  uriTemplate: 'classmoji://{org}/{slug}/roster',
  title: 'Student roster',
  description:
    'Students enrolled in the classroom (teaching team only), the first page of ' +
    `${ROSTER_PAGE_DEFAULT} in user id order (get_roster pages on with next_cursor); count is ` +
    'the total. OWNER additionally sees contact fields, lms_linked and removed_students; OWNER ' +
    'and TEACHER see each letter_grade override and private staff comment.',
  scope: 'read',
  roles: TEACHING_TEAM,
  auditRead: { resourceType: 'STUDENT_ROSTER' },
  handler: async (vars, ctx) => {
    const { classroomId, role } = classroomCtx(ctx);
    const cursor = vars.cursor || null;
    const limit = pageSize(vars.limit);
    // One row past the page says whether another follows.
    const [rows, total] = await Promise.all([
      ClassmojiService.classroomMembership.findUsersByRole(
        classroomId,
        'STUDENT',
        {},
        {
          take: limit + 1,
          after: cursor,
        }
      ) as Promise<RosterRow[]>,
      ClassmojiService.classroomMembership.countByRole(classroomId, 'STUDENT'),
    ]);
    const students = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? (students.at(-1)?.id ?? null) : null;

    const isOwner = role === 'OWNER';
    // The gradebook's tier (requireClassroomStaff): OWNER and TEACHER.
    const seesGradeFields = role === 'OWNER' || role === 'TEACHER';
    // With the first page only: one list for the whole roster.
    const removed =
      isOwner && !cursor ? await ClassmojiService.ltiBlock.listBlockedForOwner(classroomId) : [];
    // OWNER only, as on the web's Students page: whose LMS link lti_pairing_undo
    // can undo, read for this page's students only.
    const lmsLinked = isOwner
      ? await ClassmojiService.ltiPairing.undoableUserIds(classroomId, {
          userIds: students.map(s => s.id),
        })
      : new Set<string>();
    return {
      count: total,
      next_cursor: nextCursor,
      students: students.map(s => ({
        ...publicUser(s),
        is_grader: s.is_grader,
        has_accepted_invite: s.has_accepted_invite,
        // OWNER-only contact fields (mirrors the roster route's loader).
        ...(isOwner
          ? {
              email: s.email ?? null,
              school_id: s.school_id ?? null,
              lms_linked: lmsLinked.has(s.id),
            }
          : {}),
        // The letter override and the staff note (mirrors the gradebook),
        // except on the caller's own row (staff who are also enrolled): the
        // note about them and their override (staff-only until release).
        ...(seesGradeFields
          ? {
              letter_grade: s.id === ctx.viewer.userId ? null : (s.letter_grade ?? null),
              comment: s.id === ctx.viewer.userId ? null : (s.comment ?? null),
            }
          : {}),
      })),
      ...(isOwner && !cursor
        ? {
            removed_students: removed.map(r => ({
              user_id: r.userId,
              name: r.name,
              removed_at: r.removedAt.toISOString(),
              still_enrolled: r.hasMembership,
              on_teaching_team: r.staff,
            })),
          }
        : {}),
    };
  },
};

interface TeamRow {
  id: string;
  name: string;
  slug: string;
  is_visible: boolean;
  memberships?: Array<{
    user?: { id: string; name?: string | null; login?: string | null; image?: string | null };
  }>;
  tags?: Array<{ tag?: { name?: string | null; team_sets?: Array<{ name: string }> } | null }>;
  git_repos?: Array<{ name: string; setup_finished_at: Date | string | null }>;
}

export const teamsResource: ResourceDefinition = {
  name: 'teams',
  uriTemplate: 'classmoji://{org}/{slug}/teams',
  title: 'Teams',
  description:
    'Teams in the classroom with member identities (id, name, login only — no contact PII), ' +
    'the team sets each belongs to, and its repositories. Students see the teams they belong ' +
    "to, other learners' names as the classroom shows them to learners; the teaching team sees " +
    'all teams, with full names.',
  scope: 'read',
  roles: MEMBER,
  // Staff see every team and its members; a student reads only their own teams.
  auditRead: { resourceType: 'TEAMS', when: classroom => isStaff(classroom.role) },
  handler: async (_vars, ctx) => {
    const { classroomId, role } = classroomCtx(ctx);
    const teams = (await ClassmojiService.team.findByClassroomId(classroomId)) as TeamRow[];

    const viewerId = ctx.viewer.userId;
    // A student's team list is their OWN teams. Membership is the whole test —
    // `is_visible` does not widen it. The web has no classroom-wide team list
    // for students; the one place it shows a student teams they are not in is
    // the tag-scoped join flow, which selects candidates by TAG
    // (team.findByTagId) rather than by this classroom-wide listing.
    const visible =
      role === 'STUDENT'
        ? teams.filter(t => (t.memberships ?? []).some(m => m.user?.id === viewerId))
        : teams;
    // Members' names as this caller gets them: a student sees other learners
    // in the classroom's learner-name mode; the teaching team sees full names.
    // A login is withheld wherever the name is shortened, except from a
    // teammate, who sees it on the team's repository anyway.
    const namer = await learnerNamerFor({ classroomId, viewerId, viewerRole: role });
    const member = (
      user: NonNullable<TeamRow['memberships']>[number]['user'],
      teammate: boolean
    ) => {
      const shown = publicUser(user);
      return shown
        ? {
            ...shown,
            name: namer.name(shown),
            login: namer.login(shown.id, shown.login, { teammate }),
          }
        : null;
    };
    const isOwnTeam = (t: TeamRow) => (t.memberships ?? []).some(m => m.user?.id === viewerId);

    return {
      count: visible.length,
      teams: visible.map(t => ({
        id: t.id,
        name: t.name,
        slug: t.slug,
        is_visible: t.is_visible,
        members: (t.memberships ?? []).map(m => member(m.user, isOwnTeam(t))).filter(Boolean),
        tags: (t.tags ?? []).map(tt => tt.tag?.name).filter(Boolean),
        // A team set is named by its tag (TeamSet.tag_id); a plain tag is not one.
        team_sets: (t.tags ?? []).flatMap(tt => (tt.tag?.team_sets ?? []).map(s => s.name)),
        // A student sees a repo once its set-up has finished, as on the web
        // (findSelfFormedForStudent); staff see every one, as their repo lists do.
        repositories: (t.git_repos ?? [])
          .filter(r => role !== 'STUDENT' || isRepoSetUp(r))
          .map(r => r.name),
      })),
    };
  },
};
