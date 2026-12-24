/**
 * Unit tests for the `roster` and `teams` resources (the read side of
 * get_roster / list_teams).
 *
 * Two policies are pinned here:
 *
 * roster — the whole teaching team may read the roster, but the field split
 * is part of the policy, not a detail: contact fields (email, school_id) are
 * present for an OWNER and ABSENT — not null — for a TEACHER or ASSISTANT, as
 * in the webapp roster route's loader (admin.$class.students). The membership
 * grade fields (letter_grade, the override; comment, the private staff note)
 * are present for an OWNER and a TEACHER, the gradebook's tier, and absent
 * for an ASSISTANT.
 *
 * teams — a STUDENT sees the teams they are a member of, and only those.
 * Membership is the whole test: the `is_visible` flag does not widen it. The
 * teaching team continues to see every team in the classroom.
 *
 * `@classmoji/services` is mocked (factory idiom) so the real shaping runs
 * against hand-built rows.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResourceDefinition, ToolContext } from '../../mcp/registry.ts';

const findUsersByRole = vi.fn();
const countByRole = vi.fn();
const teamFindByClassroomId = vi.fn();
const undoableUserIds = vi.fn();

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomMembership: {
      findUsersByRole: (...a: unknown[]) => findUsersByRole(...a),
      countByRole: (...a: unknown[]) => countByRole(...a),
    },
    team: { findByClassroomId: (...a: unknown[]) => teamFindByClassroomId(...a) },
    // The OWNER's removed students (pinned by tools/__tests__/rosterBlockLift.test.ts).
    ltiBlock: { listBlockedForOwner: async () => [] },
    // The OWNER's undoable LMS links (lms_linked).
    ltiPairing: { undoableUserIds: (...a: unknown[]) => undoableUserIds(...a) },
  },
}));

/**
 * The learner-name rule's own logic runs (namerFrom); only the classroom's
 * mode and its staff and test students, which come from the database, are
 * set here.
 */
const names = vi.hoisted(() => ({
  mode: 'full' as 'full' | 'first_initial',
  calls: [] as unknown[],
  /** Each `login` call: the member and whether it was asked as a teammate. */
  loginCalls: [] as Array<{ id: string | null | undefined; teammate: boolean | undefined }>,
}));
vi.mock('@classmoji/services/learner-name', async () => {
  const actual = await vi.importActual<typeof import('@classmoji/services/learner-name')>(
    '@classmoji/services/learner-name'
  );
  return {
    ...actual,
    learnerNamerFor: async (args: { viewerId: string; viewerRole?: string | null }) => {
      names.calls.push(args);
      const namer = actual.namerFrom({
        mode: actual.isTeachingRole(args.viewerRole) ? 'full' : names.mode,
        viewerId: args.viewerId,
        staff: new Set(['staff-1']),
        testStudents: new Set(['tester']),
      });
      return {
        ...namer,
        login: (...a: Parameters<typeof namer.login>) => {
          names.loginCalls.push({ id: a[0], teammate: a[2]?.teammate });
          return namer.login(...a);
        },
      };
    },
  };
});

const { rosterResource, teamsResource } = await import('../roster.ts');

const VARS = { org: 'test-org', slug: 'winter-2025' };
const URI = new URL('classmoji://test-org/winter-2025/roster');

/** Resource handlers take (vars, ctx, uri); the uri is inert for these two. */
const read = async <T>(resource: ResourceDefinition, ctx: ToolContext): Promise<T> =>
  (await resource.handler(VARS, ctx, URI)) as T;

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';

function ctxFor(role: Role, userId: string): ToolContext {
  return {
    viewer: { userId, clientId: 'c', scopes: new Set(['read']) },
    classroom: {
      classroomId: 'class-1',
      role,
      status: 'ACTIVE',
      membership: { id: 'm-1', role },
      classroom: { settings: {} },
    },
  } as unknown as ToolContext;
}

const STUDENT_ROW = {
  id: 'student-1',
  name: 'Ada Lovelace',
  login: 'ada',
  image: 'https://example.test/ada.png',
  email: 'ada@school.test',
  school_id: 'F00123',
  is_grader: false,
  has_accepted_invite: true,
  letter_grade: 'A-',
  comment: 'strong on recursion',
};

const CONTACT_FIELDS = ['email', 'school_id'] as const;
const GRADE_FIELDS = ['letter_grade', 'comment'] as const;

beforeEach(() => {
  findUsersByRole.mockReset();
  teamFindByClassroomId.mockReset();
  undoableUserIds.mockReset();
  findUsersByRole.mockResolvedValue([STUDENT_ROW]);
  countByRole.mockReset();
  countByRole.mockResolvedValue(1);
  undoableUserIds.mockResolvedValue(new Set(['student-1']));
});

// ─── roster: teaching-team read, OWNER-only fields ───────────────────────────

describe('roster resource', () => {
  it('gives an OWNER the identity fields plus the contact and grade fields', async () => {
    const payload = await read<{
      count: number;
      students: Array<Record<string, unknown>>;
    }>(rosterResource, ctxFor('OWNER', 'owner-1'));

    expect(payload.count).toBe(1);
    expect(payload.students[0]).toMatchObject({
      id: 'student-1',
      name: 'Ada Lovelace',
      login: 'ada',
      is_grader: false,
      has_accepted_invite: true,
      email: 'ada@school.test',
      school_id: 'F00123',
      letter_grade: 'A-',
      comment: 'strong on recursion',
      lms_linked: true,
    });
    // The page's students only, never the whole class.
    expect(undoableUserIds).toHaveBeenCalledWith('class-1', { userIds: ['student-1'] });
  });

  it('reads the first page by keyset, with the total and no next page', async () => {
    countByRole.mockResolvedValue(1);
    const payload = await read<{ count: number; next_cursor: string | null }>(
      rosterResource,
      ctxFor('ASSISTANT', 'assistant-1')
    );
    expect(findUsersByRole).toHaveBeenCalledWith(
      'class-1',
      'STUDENT',
      {},
      {
        take: 201,
        after: null,
      }
    );
    expect(countByRole).toHaveBeenCalledWith('class-1', 'STUDENT');
    expect(payload).toMatchObject({ count: 1, next_cursor: null });
  });

  it('marks lms_linked false for an OWNER where the student has no undoable LMS link', async () => {
    undoableUserIds.mockResolvedValue(new Set(['someone-else']));
    const payload = await read<{ students: Array<Record<string, unknown>> }>(
      rosterResource,
      ctxFor('OWNER', 'owner-1')
    );
    expect(payload.students[0]!.lms_linked).toBe(false);
  });

  it.each(['TEACHER', 'ASSISTANT'] as const)(
    'gives a %s no lms_linked and reads no LMS links',
    async role => {
      const payload = await read<{ students: Array<Record<string, unknown>> }>(
        rosterResource,
        ctxFor(role, 'staff-1')
      );
      expect('lms_linked' in payload.students[0]!).toBe(false);
      expect(undoableUserIds).not.toHaveBeenCalled();
    }
  );

  it('gives a TEACHER the grade fields but not the contact fields (absent, not null)', async () => {
    const payload = await read<{
      count: number;
      students: Array<Record<string, unknown>>;
    }>(rosterResource, ctxFor('TEACHER', 'teacher-1'));

    const row = payload.students[0];
    expect(row).toMatchObject({
      id: 'student-1',
      login: 'ada',
      letter_grade: 'A-',
      comment: 'strong on recursion',
    });
    for (const field of CONTACT_FIELDS) {
      expect(field in row).toBe(false);
    }
    expect(JSON.stringify(payload)).not.toContain('ada@school.test');
    expect(JSON.stringify(payload)).not.toContain('F00123');
  });

  it("withholds the note and override on the caller's own row (staff also enrolled)", async () => {
    findUsersByRole.mockResolvedValue([
      STUDENT_ROW,
      { ...STUDENT_ROW, id: 'teacher-1', comment: 'about the teacher', letter_grade: 'B' },
    ]);
    const payload = await read<{ students: Array<Record<string, unknown>> }>(
      rosterResource,
      ctxFor('TEACHER', 'teacher-1')
    );
    expect(payload.students[0]).toMatchObject({
      letter_grade: 'A-',
      comment: 'strong on recursion',
    });
    expect(payload.students[1]).toMatchObject({ letter_grade: null, comment: null });
    expect(JSON.stringify(payload)).not.toContain('about the teacher');
  });

  it('gives an ASSISTANT identity only: no contact or grade fields, the note never', async () => {
    const payload = await read<{
      count: number;
      students: Array<Record<string, unknown>>;
    }>(rosterResource, ctxFor('ASSISTANT', 'staff-1'));

    expect(payload.count).toBe(1);
    const row = payload.students[0];
    // The roster is readable — identity and status still come through.
    expect(row).toMatchObject({
      id: 'student-1',
      name: 'Ada Lovelace',
      login: 'ada',
      is_grader: false,
      has_accepted_invite: true,
    });
    // The keys must be missing entirely, so nothing to reveal downstream.
    for (const field of [...CONTACT_FIELDS, ...GRADE_FIELDS]) {
      expect(field in row).toBe(false);
    }
    const text = JSON.stringify(payload);
    expect(text).not.toContain('ada@school.test');
    expect(text).not.toContain('F00123');
    expect(text).not.toContain('strong on recursion');
    expect(text).not.toContain('A-');
  });
});

// ─── teams: a student sees their own teams ───────────────────────────────────

describe('teams resource', () => {
  const member = (id: string) => ({ user: { id, name: id, login: id, image: null } });

  const TEAMS = [
    {
      id: 't-own',
      name: 'Team Own',
      slug: 'team-own',
      is_visible: false,
      memberships: [member('student-1'), member('student-2')],
      // One tag names a team set; the other is a plain tag.
      tags: [
        { tag: { name: 'project-1', team_sets: [{ name: 'Project 1 teams' }] } },
        { tag: { name: 'lab', team_sets: [] } },
      ],
      git_repos: [
        { name: 'project-1-team-own', setup_finished_at: new Date('2026-12-01') },
        // A second repository's repo, still being set up.
        { name: 'project-2-team-own', setup_finished_at: null },
      ],
    },
    {
      id: 't-other-visible',
      name: 'Team Other Visible',
      slug: 'team-other-visible',
      is_visible: true,
      memberships: [member('student-3')],
      tags: [],
    },
    {
      id: 't-other-hidden',
      name: 'Team Other Hidden',
      slug: 'team-other-hidden',
      is_visible: false,
      memberships: [member('student-4')],
      tags: [],
    },
  ];

  beforeEach(() => {
    teamFindByClassroomId.mockResolvedValue(TEAMS);
    names.mode = 'full';
    names.calls = [];
    names.loginCalls = [];
  });

  describe('learner names', () => {
    const NAMED = [
      {
        id: 't-own',
        name: 'Team Own',
        slug: 'team-own',
        is_visible: false,
        memberships: [
          { user: { id: 'student-1', name: 'Ada Lovelace', login: 'ada', image: null } },
          { user: { id: 'student-2', name: 'Grace Hopper', login: 'grace', image: null } },
          { user: { id: 'staff-1', name: 'Alan Turing', login: 'alan', image: null } },
          { user: { id: 'tester', name: 'Someone', login: null, image: null } },
        ],
        tags: [],
      },
    ];
    const memberNames = async (role: Role, userId: string) => {
      teamFindByClassroomId.mockResolvedValue(NAMED);
      const payload = await read<{ teams: Array<{ members: Array<{ name: string | null }> }> }>(
        teamsResource,
        ctxFor(role, userId)
      );
      return payload.teams[0].members.map(m => m.name);
    };

    it('a student sees other learners as first name and initial in that mode', async () => {
      names.mode = 'first_initial';
      expect(await memberNames('STUDENT', 'student-1')).toEqual([
        'Ada Lovelace',
        'Grace H.',
        'Alan Turing',
        'Test student',
      ]);
      expect(names.calls).toEqual([
        { classroomId: 'class-1', viewerId: 'student-1', viewerRole: 'STUDENT' },
      ]);
    });

    it.each([['OWNER'], ['TEACHER'], ['ASSISTANT']] as const)(
      '%s keeps full names in that mode',
      async role => {
        names.mode = 'first_initial';
        expect(await memberNames(role, 'staff-1')).toEqual([
          'Ada Lovelace',
          'Grace Hopper',
          'Alan Turing',
          'Test student',
        ]);
      }
    );

    // MUTATION: drop `teammate` from the login call → their teammates' logins go; fails.
    it('a student keeps their own teammates’ logins in that mode', async () => {
      names.mode = 'first_initial';
      teamFindByClassroomId.mockResolvedValue(NAMED);
      const payload = await read<{ teams: Array<{ members: Array<{ login: string | null }> }> }>(
        teamsResource,
        ctxFor('STUDENT', 'student-1')
      );
      expect(payload.teams[0].members.map(m => m.login)).toEqual(['ada', 'grace', 'alan', null]);
      expect(names.loginCalls.every(c => c.teammate === true)).toBe(true);
    });

    // MUTATION: pass `teammate: true` for every team → staff reading a team
    // they are not on ask as teammates; fails.
    it('asks the namer as a teammate only for a team the viewer is on', async () => {
      teamFindByClassroomId.mockResolvedValue([
        ...NAMED,
        {
          id: 't-else',
          name: 'Team Else',
          slug: 'team-else',
          is_visible: true,
          memberships: [
            { user: { id: 'student-3', name: 'Mary Somerville', login: 'mary', image: null } },
          ],
          tags: [],
        },
      ]);
      await read(teamsResource, ctxFor('OWNER', 'staff-1'));
      expect(names.loginCalls.find(c => c.id === 'student-2')?.teammate).toBe(true);
      expect(names.loginCalls.find(c => c.id === 'student-3')?.teammate).toBe(false);
    });

    it('a student sees full names in full mode', async () => {
      expect(await memberNames('STUDENT', 'student-1')).toEqual([
        'Ada Lovelace',
        'Grace Hopper',
        'Alan Turing',
        'Test student',
      ]);
    });
  });

  it('returns a STUDENT only the teams they belong to, whatever is_visible says', async () => {
    const payload = await read<{
      count: number;
      teams: Array<Record<string, unknown>>;
    }>(teamsResource, ctxFor('STUDENT', 'student-1'));

    expect(payload.count).toBe(1);
    expect(payload.teams.map(t => t.id)).toEqual(['t-own']);
    // The one visible team the student is not on is not part of their list.
    expect(payload.teams.map(t => t.id)).not.toContain('t-other-visible');
  });

  it('returns an empty list for a STUDENT on no team', async () => {
    const payload = await read<{ count: number; teams: unknown[] }>(
      teamsResource,
      ctxFor('STUDENT', 'student-99')
    );

    expect(payload.count).toBe(0);
    expect(payload.teams).toEqual([]);
  });

  it.each([['OWNER'], ['TEACHER'], ['ASSISTANT']] as const)(
    '%s still sees every team in the classroom',
    async role => {
      const payload = await read<{
        count: number;
        teams: Array<Record<string, unknown>>;
      }>(teamsResource, ctxFor(role, 'staff-1'));

      expect(payload.count).toBe(3);
      expect(payload.teams.map(t => t.id)).toEqual(['t-own', 't-other-visible', 't-other-hidden']);
    }
  );

  it('keeps the row shape narrow: public identity, tag and team set names, repo names', async () => {
    const payload = await read<{ teams: Array<Record<string, unknown>> }>(
      teamsResource,
      ctxFor('STUDENT', 'student-1')
    );

    expect(payload.teams[0]).toEqual({
      id: 't-own',
      name: 'Team Own',
      slug: 'team-own',
      is_visible: false,
      members: [
        { id: 'student-1', name: 'student-1', login: 'student-1', avatar: null },
        { id: 'student-2', name: 'student-2', login: 'student-2', avatar: null },
      ],
      tags: ['project-1', 'lab'],
      team_sets: ['Project 1 teams'],
      repositories: ['project-1-team-own'],
    });
  });

  it('shows a STUDENT only the repos whose set-up has finished, and staff every one', async () => {
    const reposFor = async (role: 'STUDENT' | 'OWNER' | 'TEACHER' | 'ASSISTANT') =>
      (
        await read<{ teams: Array<{ id: string; repositories: string[] }> }>(
          teamsResource,
          ctxFor(role, role === 'STUDENT' ? 'student-1' : 'staff-1')
        )
      ).teams.find(t => t.id === 't-own')?.repositories;

    expect(await reposFor('STUDENT')).toEqual(['project-1-team-own']);
    for (const role of ['OWNER', 'TEACHER', 'ASSISTANT'] as const) {
      expect(await reposFor(role)).toEqual(['project-1-team-own', 'project-2-team-own']);
    }
  });
});
