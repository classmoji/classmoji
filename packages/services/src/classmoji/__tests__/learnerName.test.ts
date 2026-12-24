/**
 * The learner-name rule without a database: the short form, the classroom's
 * mode (an explicit setting wins, a Coursera course link makes first name and
 * initial the default), the test student's label, who gets which name, and
 * the helpers each surface uses (team rows, peer-review targets and
 * snapshots, roster options, comment authors, the settings value).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ users: [] as Array<Record<string, unknown>> }));

vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({
    user: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        db.users.filter(user => where.id.in.includes(user.id as string))
      ),
    },
  }),
}));

const {
  displayLearnerName,
  nameReviewTarget,
  nameRosterOptions,
  nameSnapshotTargets,
  nameTeamMembers,
  namerFrom,
  parseLearnerNameMode,
  resolveLearnerNameMode,
  shortLearnerName,
  TEST_STUDENT_LABEL,
} = await import('../learnerName.ts');
const { toThreadDto } = await import('../pageComments.service.ts');
const { normalizeLearnerNameDisplaySetting, ClassroomSettingsValidationError } =
  await import('../classroom.service.ts');

beforeEach(() => {
  db.users = [];
});

describe('shortLearnerName / displayLearnerName', () => {
  it('keeps the first word and the initial of the last word', () => {
    expect(shortLearnerName('Ada Lovelace')).toBe('Ada L.');
    expect(shortLearnerName('  Ada   King  Lovelace ')).toBe('Ada L.');
    expect(shortLearnerName('José Álvarez')).toBe('José Á.');
  });

  it('leaves a one-word name as it is', () => {
    expect(shortLearnerName('Plato')).toBe('Plato');
    expect(displayLearnerName({ name: 'Plato' }, 'first_initial')).toBe('Plato');
  });

  it('gives the name as stored in full mode', () => {
    expect(displayLearnerName({ name: 'Ada Lovelace' }, 'full')).toBe('Ada Lovelace');
    expect(displayLearnerName({ name: 'Ada Lovelace' }, 'first_initial')).toBe('Ada L.');
  });

  it('answers null for a missing or blank name, so the surface keeps its fallback', () => {
    for (const name of [null, undefined, '', '   ']) {
      expect(displayLearnerName({ name }, 'first_initial')).toBeNull();
      expect(displayLearnerName({ name }, 'full')).toBeNull();
    }
  });

  it('calls a test student "Test student" in every mode', () => {
    for (const mode of ['full', 'first_initial'] as const) {
      expect(displayLearnerName({ name: 'Test student', isTestStudent: true }, mode)).toBe(
        TEST_STUDENT_LABEL
      );
      expect(displayLearnerName({ name: null, isTestStudent: true }, mode)).toBe('Test student');
    }
  });
});

describe('resolveLearnerNameMode', () => {
  it('defaults to first name and initial with a Coursera course link, else full', () => {
    expect(resolveLearnerNameMode(null, true)).toBe('first_initial');
    expect(resolveLearnerNameMode(null, false)).toBe('full');
    expect(resolveLearnerNameMode(undefined, false)).toBe('full');
  });

  it('lets an explicit setting win either way', () => {
    expect(resolveLearnerNameMode('full', true)).toBe('full');
    expect(resolveLearnerNameMode('first_initial', false)).toBe('first_initial');
  });

  it('reads anything but a mode as unset', () => {
    expect(parseLearnerNameMode('initials')).toBeNull();
    expect(resolveLearnerNameMode('initials' as never, false)).toBe('full');
  });
});

describe('namerFrom: who gets which name', () => {
  const staff = new Set(['teacher']);
  const testStudents = new Set(['tester']);
  const learner = namerFrom({ mode: 'first_initial', viewerId: 'me', staff, testStudents });

  it("shortens another learner's name for a learner", () => {
    expect(learner.name({ id: 'other', name: 'Grace Hopper' })).toBe('Grace H.');
    expect(learner.shortens('other')).toBe(true);
  });

  it('keeps the viewer their own full name', () => {
    expect(learner.name({ id: 'me', name: 'Ada Lovelace' })).toBe('Ada Lovelace');
    expect(learner.shortens('me')).toBe(false);
  });

  it("keeps teaching staff's names in full: they are not learners", () => {
    expect(learner.name({ id: 'teacher', name: 'Alan Turing' })).toBe('Alan Turing');
  });

  it('labels the test student for everyone', () => {
    expect(learner.name({ id: 'tester', name: 'Test student' })).toBe('Test student');
    const full = namerFrom({ mode: 'full', viewerId: 'teacher', staff, testStudents });
    expect(full.name({ id: 'tester', name: 'Someone' })).toBe('Test student');
  });

  it('shortens a deleted user (no id) and keeps null for no name', () => {
    expect(learner.name({ id: null, name: 'Grace Hopper' })).toBe('Grace H.');
    expect(learner.name({ id: 'other', name: null })).toBeNull();
  });

  it('changes nothing in full mode', () => {
    const full = namerFrom({ mode: 'full', viewerId: 'me', staff, testStudents });
    expect(full.name({ id: 'other', name: 'Grace Hopper' })).toBe('Grace Hopper');
    expect(full.shortens('other')).toBe(false);
    expect(full.login('other', 'ghopper')).toBe('ghopper');
  });

  it("withholds a shortened learner's login, except from a teammate", () => {
    expect(learner.login('other', 'ghopper')).toBeNull();
    expect(learner.login('other', 'ghopper', { teammate: true })).toBe('ghopper');
    expect(learner.login('me', 'ada')).toBe('ada');
    expect(learner.login('teacher', 'aturing')).toBe('aturing');
    expect(learner.login('other', null)).toBeNull();
  });
});

describe('surface helpers', () => {
  const learner = namerFrom({
    mode: 'first_initial',
    viewerId: 'me',
    staff: new Set(['teacher']),
    testStudents: new Set(),
  });
  const staffViewer = namerFrom({
    mode: 'full',
    viewerId: 'teacher',
    staff: new Set(['teacher']),
    testStudents: new Set(),
  });

  it('renames team members and leaves the rest of the row alone', () => {
    const team = {
      id: 't1',
      name: 'Team Rocket',
      memberships: [
        { user_id: 'me', user: { id: 'me', name: 'Ada Lovelace', login: 'ada' } },
        { user_id: 'other', user: { id: 'other', name: 'Grace Hopper', login: 'grace' } },
      ],
    };
    const named = nameTeamMembers(team, learner);
    expect(named.name).toBe('Team Rocket');
    expect(named.memberships.map(m => m.user.name)).toEqual(['Ada Lovelace', 'Grace H.']);
    expect(named.memberships[1].user.login).toBe('grace');
    expect(nameTeamMembers(team, staffViewer).memberships[1].user.name).toBe('Grace Hopper');
  });

  it('renames peer-review targets and stored snapshots', () => {
    expect(nameReviewTarget({ user_id: 'other', name: 'Grace Hopper' }, learner).name).toBe(
      'Grace H.'
    );
    const snapshot = {
      targets: { g1: [{ user_id: 'other', name: 'Grace Hopper', removed: false }, 'junk'] },
      groups: { g1: { team_id: 't1' } },
    };
    expect(nameSnapshotTargets(snapshot, learner)).toEqual({
      targets: { g1: [{ user_id: 'other', name: 'Grace H.', removed: false }, 'junk'] },
      groups: { g1: { team_id: 't1' } },
    });
    expect(nameSnapshotTargets(snapshot, staffViewer)).toEqual(snapshot);
    expect(nameSnapshotTargets(null, learner)).toBeNull();
  });

  it('relabels roster options for a learner, keeping ids, staff and teaching-team options', async () => {
    db.users = [
      { id: 'other', name: 'Grace Hopper', accounts: [] },
      {
        id: 'nameless',
        name: null,
        accounts: [
          { provider_id: 'github', account_id: '1', username: 'ghost', image: null, email: null },
        ],
      },
    ];
    const fields = [
      {
        id: 'partner',
        type: 'roster_select',
        optionSource: 'roster',
        options: [
          { id: 'me', label: 'Ada Lovelace (ada)' },
          { id: 'other', label: 'Grace Hopper (grace)' },
          { id: 'nameless', label: 'ghost' },
          { id: 'teacher', label: 'Alan Turing (alan)' },
          { id: 'gone', label: 'Old Name (old)' },
        ],
      },
      {
        id: 'ta',
        type: 'roster_select',
        optionSource: 'teaching_team',
        options: [{ id: 'teacher', label: 'Alan Turing (alan)' }],
      },
      {
        id: 'reviews',
        type: 'repeat_group',
        fields: [
          {
            id: 'inner',
            type: 'roster_select',
            options: [{ id: 'other', label: 'Grace Hopper (grace)' }],
          },
        ],
      },
    ] as never;

    const named = (await nameRosterOptions(fields, learner)) as Array<Record<string, unknown>>;
    expect(named[0].options).toEqual([
      { id: 'me', label: 'Ada Lovelace (ada)' },
      { id: 'other', label: 'Grace H.' },
      { id: 'nameless', label: 'ghost' },
      { id: 'teacher', label: 'Alan Turing (alan)' },
      { id: 'gone', label: 'Old N.' },
    ]);
    expect(named[1]).toBe((fields as unknown[])[1]);
    expect((named[2].fields as Array<Record<string, unknown>>)[0].options).toEqual([
      { id: 'other', label: 'Grace H.' },
    ]);
    expect(await nameRosterOptions(fields, staffViewer)).toBe(fields);
  });

  it('names comment authors through the namer, keeping the unnamed fallback', () => {
    const at = new Date('2026-12-01T00:00:00Z');
    const row = {
      id: 'th1',
      block_id: null,
      quote: null,
      quote_occurrence: 0,
      resolved_at: at,
      resolved_by: { id: 'teacher', name: 'Alan Turing', image: null },
      created_at: at,
      comments: [
        {
          id: 'c1',
          author_id: 'other',
          author: { id: 'other', name: 'Grace Hopper', image: null },
          body: 'hi',
          created_at: at,
          edited_at: null,
          reactions: [],
        },
        {
          id: 'c2',
          author_id: 'blank',
          author: { id: 'blank', name: null, image: null },
          body: 'yo',
          created_at: at,
          edited_at: null,
          reactions: [],
        },
      ],
    } as never;
    const options = (nameOf?: (u: { id: string; name: string | null }) => string | null) => ({
      viewerUserId: 'me',
      access: { canWrite: true, canModerate: false },
      badges: new Map([['teacher', 'Instructor' as const]]),
      nameOf,
    });
    const shown = toThreadDto(
      row,
      options(user => learner.name(user))
    );
    expect(shown.comments.map(c => c.author?.name)).toEqual(['Grace H.', 'Class member']);
    expect(shown.resolvedBy?.name).toBe('Alan Turing');
    expect(toThreadDto(row, options()).comments[0].author?.name).toBe('Grace Hopper');
  });
});

describe('normalizeLearnerNameDisplaySetting', () => {
  it('stores a mode, and null for a clear', () => {
    expect(normalizeLearnerNameDisplaySetting('full')).toBe('full');
    expect(normalizeLearnerNameDisplaySetting('first_initial')).toBe('first_initial');
    expect(normalizeLearnerNameDisplaySetting(null)).toBeNull();
    expect(normalizeLearnerNameDisplaySetting('  ')).toBeNull();
  });

  it('refuses anything else', () => {
    for (const value of ['initials', 1, true, {}]) {
      expect(() => normalizeLearnerNameDisplaySetting(value)).toThrow(
        ClassroomSettingsValidationError
      );
    }
  });
});
