/**
 * lexicon.service with Prisma mocked: the viewer rule (pure), the input checks
 * in front of every write, ids that are not usable never reaching Prisma, the
 * cap taken under a per-classroom lock, and the term-use recorder never
 * throwing.
 *
 * The real-database behaviour (classroom and user isolation, duplicate terms,
 * search, audit rows) is in lexicon.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LEXICON_LIMITS } from '@classmoji/utils';
import type { LexiconViewer } from '../lexicon.service.ts';

const db = vi.hoisted(() => ({
  membershipFindMany: vi.fn(),
  termFindMany: vi.fn(),
  termFindFirst: vi.fn(),
  termCount: vi.fn(),
  termCreate: vi.fn(),
  moduleFindFirst: vi.fn(),
  moduleFindMany: vi.fn(),
  useFindMany: vi.fn(),
  useDeleteMany: vi.fn(),
  useCreateMany: vi.fn(),
  transaction: vi.fn(),
  executeRaw: vi.fn(),
  reportError: vi.fn(),
  record: vi.fn(),
}));

vi.mock('@classmoji/utils/error-report', () => ({
  reportError: (...a: unknown[]) => db.reportError(...a),
}));

vi.mock('../audit.service.ts', async () => {
  const actual = await vi.importActual<typeof import('../audit.service.ts')>('../audit.service.ts');
  return {
    ...actual,
    recordForActor: (...a: unknown[]) => db.record(...a),
  };
});

vi.mock('@classmoji/database', async () => {
  const client = {
    classroomMembership: {
      findMany: (...a: unknown[]) => db.membershipFindMany(...a),
    },
    lexiconTerm: {
      findMany: (...a: unknown[]) => db.termFindMany(...a),
      findFirst: (...a: unknown[]) => db.termFindFirst(...a),
      count: (...a: unknown[]) => db.termCount(...a),
      create: (...a: unknown[]) => db.termCreate(...a),
      // Built into the array transaction, whose result `db.transaction` gives.
      deleteMany: () => 'lexiconTerm.deleteMany',
    },
    lexiconTermKnow: { deleteMany: () => 'lexiconTermKnow.deleteMany' },
    module: {
      findFirst: (...a: unknown[]) => db.moduleFindFirst(...a),
      findMany: (...a: unknown[]) => db.moduleFindMany(...a),
    },
    lexiconTermUse: {
      findMany: (...a: unknown[]) => db.useFindMany(...a),
      deleteMany: (...a: unknown[]) => db.useDeleteMany(...a),
      createMany: (...a: unknown[]) => db.useCreateMany(...a),
    },
    $executeRaw: (...a: unknown[]) => db.executeRaw(...a),
    // The callback form runs against this same client (as the transaction
    // client); the array form is recorded.
    $transaction: (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(client) : db.transaction(arg),
  };
  return {
    ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
      '@classmoji/database/gitIdentity'
    )),
    default: () => client,
  };
});

const lexicon = await import('../lexicon.service.ts');
const { LexiconError } = lexicon;

const CLASSROOM = 'classroom-1';
const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const ACTOR = { userId: 'u1', role: 'OWNER' as const, tool: 'test' };

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset();
});

const m = (role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT', accepted = true) => ({
  role,
  has_accepted_invite: accepted,
});

/** `lexiconViewer` for a user whose membership rows in the classroom are `rows`. */
async function viewerOf(
  rows: ReturnType<typeof m>[],
  roleCeiling?: 'STUDENT' | 'ASSISTANT' | 'OWNER'
) {
  db.membershipFindMany.mockResolvedValue(rows);
  return lexicon.lexiconViewer({ userId: 'u1', classroomId: CLASSROOM, roleCeiling });
}

/** A viewer as the rule builds one (no read). */
const viewerLike = (fields: Partial<LexiconViewer>): LexiconViewer => ({
  role: null,
  acceptedRole: null,
  canRead: false,
  canWrite: false,
  canKnow: false,
  seesDrafts: false,
  ...fields,
});

describe('the viewer rule (lexiconViewer)', () => {
  it('reads nothing for a non-member', async () => {
    expect(await viewerOf([])).toEqual({
      role: null,
      acceptedRole: null,
      canRead: false,
      canWrite: false,
      canKnow: false,
      seesDrafts: false,
    });
  });

  it('lets the accepted teaching team write, and every accepted member tick', async () => {
    for (const role of ['OWNER', 'TEACHER', 'ASSISTANT'] as const) {
      expect(await viewerOf([m(role)])).toMatchObject({
        role,
        acceptedRole: role,
        canRead: true,
        canWrite: true,
        canKnow: true,
        seesDrafts: true,
      });
    }
    expect(await viewerOf([m('STUDENT')])).toEqual({
      role: 'STUDENT',
      acceptedRole: 'STUDENT',
      canRead: true,
      canWrite: false,
      canKnow: true,
      seesDrafts: false,
    });
  });

  it('lets a pending member read but neither write nor tick', async () => {
    expect(await viewerOf([m('STUDENT', false)])).toMatchObject({
      canRead: true,
      canWrite: false,
      canKnow: false,
      seesDrafts: false,
    });
    // A pending teacher sees drafts (the pages' rule) but writes nothing.
    expect(await viewerOf([m('TEACHER', false)])).toMatchObject({
      role: 'TEACHER',
      acceptedRole: null,
      canRead: true,
      canWrite: false,
      canKnow: false,
      seesDrafts: true,
    });
  });

  it('reads a pending OWNER with an accepted STUDENT row as a student who sees drafts', async () => {
    expect(await viewerOf([m('OWNER', false), m('STUDENT')])).toEqual({
      role: 'OWNER',
      acceptedRole: 'STUDENT',
      canRead: true,
      canWrite: false,
      canKnow: true,
      seesDrafts: true,
    });
  });

  it('clamps every role down to the ceiling, never up', async () => {
    expect(await viewerOf([m('OWNER')], 'STUDENT')).toEqual({
      role: 'STUDENT',
      acceptedRole: 'STUDENT',
      canRead: true,
      canWrite: false,
      canKnow: true,
      seesDrafts: false,
    });
    expect(await viewerOf([m('OWNER')], 'ASSISTANT')).toMatchObject({
      role: 'ASSISTANT',
      canWrite: true,
    });
    expect(await viewerOf([m('STUDENT')], 'OWNER')).toMatchObject({
      role: 'STUDENT',
      canWrite: false,
    });
  });
});

describe('lexiconViewer', () => {
  it('never reads with an unusable id', async () => {
    for (const bad of [undefined, null, '', 42, { not: '' }, 'x'.repeat(256)]) {
      const viewer = await lexicon.lexiconViewer({ userId: bad as string, classroomId: CLASSROOM });
      expect(viewer.canRead).toBe(false);
    }
    expect(db.membershipFindMany).not.toHaveBeenCalled();
  });

  it('reads one classroom for one user and applies the ceiling', async () => {
    db.membershipFindMany.mockResolvedValue([m('TEACHER')]);
    const viewer = await lexicon.lexiconViewer({
      userId: 'u1',
      classroomId: CLASSROOM,
      roleCeiling: 'STUDENT',
    });
    expect(db.membershipFindMany).toHaveBeenCalledWith({
      where: { user_id: 'u1', classroom_id: CLASSROOM },
      select: { role: true, has_accepted_invite: true },
    });
    expect(viewer).toMatchObject({ role: 'STUDENT', canWrite: false });
  });

  it('reads a confined launch session in its own classroom as a student', async () => {
    db.membershipFindMany.mockResolvedValue([m('STUDENT')]);
    const viewer = await lexicon.lexiconViewer({
      userId: 'u1',
      classroomId: CLASSROOM,
      confined: { classroomId: CLASSROOM },
    });
    expect(db.membershipFindMany).toHaveBeenCalledWith({
      where: { user_id: 'u1', classroom_id: CLASSROOM, role: 'STUDENT' },
      select: { role: true, has_accepted_invite: true },
    });
    expect(viewer).toMatchObject({
      role: 'STUDENT',
      canRead: true,
      canKnow: true,
      canWrite: false,
    });
  });

  it('gives a confined launch session of another classroom nothing, reading nothing', async () => {
    db.membershipFindMany.mockResolvedValue([m('STUDENT')]);
    const viewer = await lexicon.lexiconViewer({
      userId: 'u1',
      classroomId: CLASSROOM,
      confined: { classroomId: '99999999-9999-4999-8999-999999999999' },
    });
    expect(db.membershipFindMany).not.toHaveBeenCalled();
    expect(viewer).toMatchObject({ canRead: false, canKnow: false });
  });
});

describe('reads answer nothing for unusable input', () => {
  const reader = viewerLike({
    role: 'STUDENT',
    acceptedRole: 'STUDENT',
    canRead: true,
    canKnow: true,
  });

  it('listTerms: a non-member, a bad classroom or a bad module id', async () => {
    expect(
      await lexicon.listTerms({
        classroomId: CLASSROOM,
        viewer: viewerLike({}),
        userId: 'u1',
      })
    ).toEqual({ total: 0, terms: [] });
    expect(await lexicon.listTerms({ classroomId: { x: 1 } as never, viewer: reader })).toEqual({
      total: 0,
      terms: [],
    });
    expect(
      await lexicon.listTerms({
        classroomId: CLASSROOM,
        viewer: reader,
        moduleId: { in: [] } as never,
      })
    ).toEqual({ total: 0, terms: [] });
    expect(db.termFindMany).not.toHaveBeenCalled();
  });

  it('hasTerms: one row of that classroom, nothing read for a bad id', async () => {
    db.termFindFirst.mockResolvedValue({ id: T1 });
    expect(await lexicon.hasTerms({ classroomId: CLASSROOM })).toBe(true);
    expect(db.termFindFirst).toHaveBeenCalledWith({
      where: { classroom_id: CLASSROOM },
      select: { id: true },
    });
    db.termFindFirst.mockResolvedValue(null);
    expect(await lexicon.hasTerms({ classroomId: CLASSROOM })).toBe(false);
    db.termFindFirst.mockClear();
    for (const bad of ['', { not: '' }, null]) {
      expect(await lexicon.hasTerms({ classroomId: bad as string })).toBe(false);
    }
    expect(db.termFindFirst).not.toHaveBeenCalled();
  });

  it('getTerm: a non-uuid term id', async () => {
    for (const bad of ['', 'x', 42, { contains: '' }, null]) {
      expect(
        await lexicon.getTerm({ classroomId: CLASSROOM, termId: bad as string, viewer: reader })
      ).toBeNull();
    }
    expect(db.termFindFirst).not.toHaveBeenCalled();
  });

  it('cardsForPage: only uuids reach the query', async () => {
    db.termFindMany.mockResolvedValue([]);
    expect(
      await lexicon.cardsForPage({
        classroomId: CLASSROOM,
        termIds: ['nope', 7 as never],
        viewer: null,
      })
    ).toEqual({});
    expect(db.termFindMany).not.toHaveBeenCalled();

    await lexicon.cardsForPage({
      classroomId: CLASSROOM,
      termIds: [T1, T1, 'x', T2],
      viewer: null,
    });
    expect(db.termFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { classroom_id: CLASSROOM, id: { in: [T1, T2] } } })
    );
  });
});

describe('listTerms paging', () => {
  const reader = viewerLike({ role: 'STUDENT', acceptedRole: 'STUDENT', canRead: true });
  const row = (id: string, term: string) => ({
    id,
    term,
    aliases: [],
    definition: 'd',
    example: null,
    module_id: null,
    related_ids: [],
    updated_at: new Date(0),
    module: null,
  });

  it('orders terms that compare equal by id, so offset pages neither repeat nor skip one', async () => {
    // The same word, composed and decomposed: localeCompare calls them equal.
    const composed = row(T2, 'caf\u00e9');
    const decomposed = row(T1, 'cafe\u0301');
    expect(composed.term.localeCompare(decomposed.term)).toBe(0);
    db.useFindMany.mockResolvedValue([]);
    for (const order of [
      [composed, decomposed],
      [decomposed, composed],
    ]) {
      db.termFindMany.mockResolvedValue(order);
      const ids: string[] = [];
      for (const offset of [0, 1]) {
        const { total, terms } = await lexicon.listTerms({
          classroomId: CLASSROOM,
          viewer: reader,
          limit: 1,
          offset,
        });
        expect(total).toBe(2);
        ids.push(...terms.map(term => term.id));
      }
      expect(ids).toEqual([T1, T2]);
    }
  });
});

describe('cardsForPage', () => {
  const row = (isPublished: boolean) => ({
    id: T1,
    term: 'closure',
    aliases: [],
    definition: 'A function with its scope.',
    example: null,
    module_id: 'module-1',
    related_ids: [],
    updated_at: new Date(0),
    module: { id: 'module-1', title: 'Week 1', is_published: isPublished },
  });
  const card = async (viewer: LexiconViewer | null, isPublished = true) => {
    db.termFindMany.mockResolvedValue([row(isPublished)]);
    return (await lexicon.cardsForPage({ classroomId: CLASSROOM, termIds: [T1], viewer }))[T1];
  };

  it('a null viewer gets the definition with no module and no "Know it"', async () => {
    expect(await card(null)).toEqual({
      id: T1,
      term: 'closure',
      aliases: [],
      definition: 'A function with its scope.',
      example: null,
      moduleTitle: null,
      moduleId: null,
      related: [],
    });
  });

  it('a member gets a published module; an unpublished one only when they see drafts', async () => {
    const student = viewerLike({ role: 'STUDENT', acceptedRole: 'STUDENT', canRead: true });
    expect(await card(student)).toMatchObject({ moduleTitle: 'Week 1', moduleId: 'module-1' });
    expect(await card(student, false)).toMatchObject({ moduleTitle: null, moduleId: null });
    expect(await card({ ...student, seesDrafts: true }, false)).toMatchObject({
      moduleTitle: 'Week 1',
      moduleId: 'module-1',
    });
  });

  it('"See also": a null viewer gets only terms among the cards; a member every related term', async () => {
    const T3 = '33333333-3333-4333-8333-333333333333';
    const onPage = [
      { ...row(true), related_ids: [T2, T3] },
      { ...row(true), id: T2, term: 'scope', related_ids: [] },
    ];
    // T3 is a term of the classroom the page does not mark.
    const table = [...onPage, { ...row(true), id: T3, term: 'hoisting', related_ids: [] }];
    db.termFindMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) =>
      table.filter(term => args.where.id.in.includes(term.id))
    );

    const anonymous = await lexicon.cardsForPage({
      classroomId: CLASSROOM,
      termIds: [T1, T2],
      viewer: null,
    });
    expect(anonymous[T1].related).toEqual([{ id: T2, term: 'scope' }]);
    expect(db.termFindMany).toHaveBeenCalledTimes(1);

    const student = viewerLike({ role: 'STUDENT', acceptedRole: 'STUDENT', canRead: true });
    const member = await lexicon.cardsForPage({
      classroomId: CLASSROOM,
      termIds: [T1, T2],
      viewer: student,
    });
    expect(member[T1].related).toEqual([
      { id: T2, term: 'scope' },
      { id: T3, term: 'hoisting' },
    ]);
  });
});

describe('a term id of another classroom', () => {
  it('updateTerm and setKnown answer NOT_FOUND, marked otherClassroom only for a foreign term', async () => {
    const refusal = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (error) {
        if (error instanceof LexiconError) {
          return { code: error.code, message: error.message, other: error.otherClassroom };
        }
        throw error;
      }
      return 'resolved';
    };
    const update = () =>
      lexicon.updateTerm({
        classroomId: CLASSROOM,
        termId: T1,
        input: { definition: 'x' },
        actor: null,
      });
    const know = () =>
      lexicon.setKnown({
        classroomId: CLASSROOM,
        termId: T1,
        userId: 'u1',
        known: true,
        actor: null,
      });

    // Not in this classroom; another classroom holds it.
    db.termFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: T1 });
    expect(await refusal(update())).toEqual({
      code: 'NOT_FOUND',
      message: 'Term not found',
      other: true,
    });
    expect(db.termFindFirst.mock.calls[1][0]).toEqual({
      where: { id: T1, classroom_id: { not: CLASSROOM } },
      select: { id: true },
    });
    db.termFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: T1 });
    expect(await refusal(know())).toEqual({
      code: 'NOT_FOUND',
      message: 'Term not found',
      other: true,
    });

    // No term anywhere: the same answer, unmarked.
    db.termFindFirst.mockResolvedValue(null);
    expect(await refusal(update())).toEqual({
      code: 'NOT_FOUND',
      message: 'Term not found',
      other: undefined,
    });
    expect(await refusal(know())).toEqual({
      code: 'NOT_FOUND',
      message: 'Term not found',
      other: undefined,
    });
  });
});

describe('deleteTerm of a term this classroom does not hold', () => {
  // The array transaction: uses, ticks, the term, the "See also" update.
  const nothingDeleted = () =>
    db.transaction.mockResolvedValue([{ count: 0 }, { count: 0 }, { count: 0 }, 0]);

  it('marks another classroom’s term otherClassroom, after one id-only read', async () => {
    nothingDeleted();
    db.termFindFirst.mockResolvedValue({ id: T1 });
    expect(
      await lexicon.deleteTerm({
        classroomId: CLASSROOM,
        termId: T1,
        actor: ACTOR,
      })
    ).toEqual({
      deleted: false,
      usedOnPages: 0,
      otherClassroom: true,
      audit: { written: 0, missed: 0 },
    });
    expect(db.termFindFirst).toHaveBeenCalledTimes(1);
    expect(db.termFindFirst).toHaveBeenCalledWith({
      where: { id: T1, classroom_id: { not: CLASSROOM } },
      select: { id: true },
    });
    expect(db.record).not.toHaveBeenCalled();
  });

  it('answers a term that exists nowhere the same way, unmarked', async () => {
    nothingDeleted();
    db.termFindFirst.mockResolvedValue(null);
    expect(
      await lexicon.deleteTerm({
        classroomId: CLASSROOM,
        termId: T1,
        actor: ACTOR,
      })
    ).toEqual({
      deleted: false,
      usedOnPages: 0,
      audit: { written: 0, missed: 0 },
    });
    expect(db.record).not.toHaveBeenCalled();
  });

  it('reads nothing more when the term was deleted', async () => {
    db.transaction.mockResolvedValue([{ count: 1 }, { count: 0 }, { count: 1 }, 0]);
    db.record.mockResolvedValue({ written: 1, missed: 0 });
    expect(
      await lexicon.deleteTerm({
        classroomId: CLASSROOM,
        termId: T1,
        actor: ACTOR,
      })
    ).toEqual({
      deleted: true,
      usedOnPages: 1,
      audit: { written: 1, missed: 0 },
    });
    expect(db.termFindFirst).not.toHaveBeenCalled();
  });
});

describe('countTerms and moduleChoices', () => {
  it('countTerms: that classroom’s rows only; nothing read for a bad id', async () => {
    db.termCount.mockResolvedValue(3);
    expect(await lexicon.countTerms({ classroomId: CLASSROOM })).toBe(3);
    expect(db.termCount).toHaveBeenCalledWith({
      where: { classroom_id: CLASSROOM },
    });
    db.termCount.mockClear();
    for (const bad of ['', { not: '' }, null]) {
      expect(await lexicon.countTerms({ classroomId: bad as string })).toBe(0);
    }
    expect(db.termCount).not.toHaveBeenCalled();
  });

  it('moduleChoices: every module of that classroom, drafts included, in display order', async () => {
    const rows = [
      { id: 'm1', title: 'Week 1' },
      { id: 'm2', title: 'Week 2 (draft)' },
    ];
    db.moduleFindMany.mockResolvedValue(rows);
    expect(await lexicon.moduleChoices({ classroomId: CLASSROOM })).toEqual(rows);
    expect(db.moduleFindMany).toHaveBeenCalledWith({
      where: { classroom_id: CLASSROOM },
      select: { id: true, title: true },
      orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
    });
    db.moduleFindMany.mockClear();
    for (const bad of ['', { not: '' }, null]) {
      expect(await lexicon.moduleChoices({ classroomId: bad as string })).toEqual([]);
    }
    expect(db.moduleFindMany).not.toHaveBeenCalled();
  });
});

describe('createTerm input', () => {
  const create = (input: Record<string, unknown>) =>
    lexicon.createTerm({
      classroomId: CLASSROOM,
      input: input as never,
      actor: ACTOR,
    });

  const code = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return error instanceof LexiconError ? error.code : error;
    }
    return 'resolved';
  };

  it('refuses bad shapes and sizes as INVALID before anything is written', async () => {
    const cases: Record<string, unknown>[] = [
      { term: '   ', definition: 'd' },
      { term: 42, definition: 'd' },
      { term: 'x'.repeat(81), definition: 'd' },
      { term: 'ok', definition: '' },
      { term: 'ok', definition: 'd'.repeat(601) },
      { term: 'ok', definition: 'd', example: 'e'.repeat(401) },
      { term: 'ok', definition: 'd', example: 5 },
      { term: 'ok', definition: 'd', aliases: 'one' },
      { term: 'ok', definition: 'd', aliases: [1] },
      { term: 'ok', definition: 'd', aliases: ['a'.repeat(81)] },
      { term: 'ok', definition: 'd', aliases: Array.from({ length: 11 }, (_, i) => `a${i}`) },
      { term: 'ok', definition: 'd', related_ids: ['not-a-uuid'] },
      { term: 'ok', definition: 'd', related_ids: { in: [] } },
      { term: 'o\u0000k', definition: 'd' },
      { term: 'ok', definition: 'd', module_id: { not: '' } },
    ];
    for (const input of cases) expect(await code(create(input))).toBe('INVALID');
    expect(
      await code(lexicon.createTerm({ classroomId: CLASSROOM, input: null as never, actor: null }))
    ).toBe('INVALID');
    expect(db.termCreate).not.toHaveBeenCalled();
    expect(db.record).not.toHaveBeenCalled();
  });

  it('refuses more than six related terms', async () => {
    const ids = Array.from(
      { length: 7 },
      (_, i) => `${String(i).repeat(8)}-0000-4000-8000-000000000000`
    );
    expect(await code(create({ term: 'ok', definition: 'd', related_ids: ids }))).toBe('INVALID');
  });

  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof LexiconError) {
        return { code: error.code, message: error.message, other: error.otherClassroom };
      }
      throw error;
    }
    return 'resolved';
  };

  it('refuses a module of another classroom, marked otherClassroom, with the same code and message', async () => {
    db.moduleFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'm-other' });
    expect(await refusal(create({ term: 'ok', definition: 'd', module_id: 'm-other' }))).toEqual({
      code: 'INVALID',
      message: 'Unknown module',
      other: true,
    });
    expect(db.moduleFindFirst.mock.calls).toEqual([
      [{ where: { id: 'm-other', classroom_id: CLASSROOM }, select: { id: true } }],
      [{ where: { id: 'm-other' }, select: { id: true } }],
    ]);

    db.moduleFindFirst.mockReset().mockResolvedValue(null);
    expect(await refusal(create({ term: 'ok', definition: 'd', module_id: 'm-none' }))).toEqual({
      code: 'INVALID',
      message: 'Unknown module',
      other: undefined,
    });
  });

  it('refuses a related term of another classroom, marked otherClassroom', async () => {
    db.termCount.mockResolvedValue(0);
    db.termFindFirst.mockResolvedValueOnce({ id: T1 });
    expect(await refusal(create({ term: 'ok', definition: 'd', related_ids: [T1] }))).toEqual({
      code: 'INVALID',
      message: 'Unknown related term',
      other: true,
    });
    expect(db.termCount).toHaveBeenCalledWith({
      where: { classroom_id: CLASSROOM, id: { in: [T1] } },
    });
    expect(db.termFindFirst).toHaveBeenCalledWith({
      where: { id: { in: [T1] }, classroom_id: { not: CLASSROOM } },
      select: { id: true },
    });

    db.termFindFirst.mockResolvedValueOnce(null);
    expect(await refusal(create({ term: 'ok', definition: 'd', related_ids: [T2] }))).toEqual({
      code: 'INVALID',
      message: 'Unknown related term',
      other: undefined,
    });
  });

  it('reads nothing more when the module and related terms are the classroom’s own', async () => {
    db.moduleFindFirst.mockResolvedValue({ id: 'm-own' });
    db.termCount.mockResolvedValueOnce(1).mockResolvedValue(500);
    expect(
      await code(create({ term: 'ok', definition: 'd', module_id: 'm-own', related_ids: [T1] }))
    ).toBe('LIMIT');
    expect(db.moduleFindFirst).toHaveBeenCalledTimes(1);
    expect(db.termFindFirst).not.toHaveBeenCalled();
  });

  it('stops at the classroom cap with LIMIT, counted under the classroom’s lock', async () => {
    const order: string[] = [];
    db.executeRaw.mockImplementation(() => {
      order.push('lock');
      return Promise.resolve(1);
    });
    db.termCount.mockImplementation(() => {
      order.push('count');
      return Promise.resolve(500);
    });
    expect(await code(create({ term: 'ok', definition: 'd' }))).toBe('LIMIT');
    expect(order).toEqual(['lock', 'count']);
    const [strings, key] = db.executeRaw.mock.calls[0]! as [TemplateStringsArray, string];
    expect(strings.join('?')).toContain('pg_advisory_xact_lock(hashtext(?))');
    expect(key).toBe(`lexicon-terms:${CLASSROOM}`);
    expect(db.termCreate).not.toHaveBeenCalled();
  });

  it('answers DUPLICATE_TERM for a unique conflict', async () => {
    db.executeRaw.mockResolvedValue(1);
    db.termCount.mockResolvedValue(0);
    db.termCreate.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    expect(await code(create({ term: 'ok', definition: 'd' }))).toBe('DUPLICATE_TERM');
    expect(db.record).not.toHaveBeenCalled();
  });

  it('trims, dedupes other names whatever their case and never keeps the term itself', async () => {
    db.executeRaw.mockResolvedValue(1);
    db.termCount.mockResolvedValue(0);
    db.termCreate.mockRejectedValue(Object.assign(new Error('stop'), { code: 'P2002' }));
    await code(
      create({
        term: '  Closure ',
        definition: ' A function with its scope. ',
        aliases: ['closures', ' Closures ', 'closure', '', 'lexical closure'],
        example: '\n\n  const f = () => x;  \n',
      })
    );
    expect(db.termCreate.mock.calls[0]![0].data).toMatchObject({
      classroom_id: CLASSROOM,
      term: 'Closure',
      definition: 'A function with its scope.',
      aliases: ['closures', 'lexical closure'],
      example: '  const f = () => x;',
      module_id: null,
      related_ids: [],
    });
  });
});

describe('setKnown and deleteTerm with unusable ids', () => {
  it('setKnown: NOT_FOUND for a non-uuid term, INVALID for a bad user', async () => {
    await expect(
      lexicon.setKnown({
        classroomId: CLASSROOM,
        termId: 'x',
        userId: 'u1',
        known: true,
        actor: null,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      lexicon.setKnown({
        classroomId: CLASSROOM,
        termId: T1,
        userId: '' as string,
        known: true,
        actor: null,
      })
    ).rejects.toMatchObject({ code: 'INVALID' });
    await expect(
      lexicon.setKnown({
        classroomId: CLASSROOM,
        termId: T1,
        userId: 'u1',
        known: 'yes' as never,
        actor: null,
      })
    ).rejects.toMatchObject({ code: 'INVALID' });
    expect(db.termFindFirst).not.toHaveBeenCalled();
  });

  it('deleteTerm: deletes nothing for a non-uuid term', async () => {
    expect(await lexicon.deleteTerm({ classroomId: CLASSROOM, termId: 'x', actor: ACTOR })).toEqual(
      {
        deleted: false,
        usedOnPages: 0,
        audit: { written: 0, missed: 0 },
      }
    );
    expect(db.transaction).not.toHaveBeenCalled();
  });
});

describe('replaceTermUses', () => {
  it('writes a batch with one term read and one transaction, skipping page ids that are not row ids', async () => {
    db.termFindMany.mockResolvedValue([{ id: T1 }, { id: T2 }]);
    db.useDeleteMany.mockReturnValue('delete-op');
    db.useCreateMany.mockReturnValue('create-op');
    db.transaction.mockResolvedValue([]);

    const written = await lexicon.replaceTermUses(CLASSROOM, [
      { pageId: 'p1', termIds: [T1, T1, T2] },
      { pageId: 'p2', termIds: [T2, 'not-a-term'] },
      { pageId: '', termIds: [T1] },
    ]);

    expect(written).toBe(3);
    expect(db.termFindMany).toHaveBeenCalledExactlyOnceWith({
      where: { classroom_id: CLASSROOM, id: { in: [T1, T2, 'not-a-term'] } },
      select: { id: true },
    });
    expect(db.useDeleteMany).toHaveBeenCalledWith({
      where: { page_id: { in: ['p1', 'p2'] }, classroom_id: CLASSROOM },
    });
    expect(db.useCreateMany).toHaveBeenCalledWith({
      data: [
        { term_id: T1, page_id: 'p1', classroom_id: CLASSROOM },
        { term_id: T2, page_id: 'p1', classroom_id: CLASSROOM },
        { term_id: T2, page_id: 'p2', classroom_id: CLASSROOM },
      ],
      skipDuplicates: true,
    });
    expect(db.transaction).toHaveBeenCalledExactlyOnceWith(['delete-op', 'create-op']);
  });

  it("reads at most the lexicon's cap of ids for one page", async () => {
    db.termFindMany.mockResolvedValue([]);
    db.useDeleteMany.mockResolvedValue({ count: 0 });
    const many = Array.from(
      { length: LEXICON_LIMITS.maxTermsPerClassroom + 5 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    );

    await lexicon.replaceTermUses(CLASSROOM, [{ pageId: 'p1', termIds: many }]);

    const read = db.termFindMany.mock.calls[0]?.[0] as { where: { id: { in: string[] } } };
    expect(read.where.id.in).toHaveLength(LEXICON_LIMITS.maxTermsPerClassroom);
  });

  it('writes nothing for a classroom id that is not a row id', async () => {
    expect(await lexicon.replaceTermUses('', [{ pageId: 'p1', termIds: [T1] }])).toBe(0);
    expect(db.termFindMany).not.toHaveBeenCalled();
    expect(db.useDeleteMany).not.toHaveBeenCalled();
  });
});

describe('recordTermUses', () => {
  const blocks = [
    { type: 'paragraph', content: [{ type: 'text', text: 'a', styles: { term: T1 } }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'b', styles: { term: T2 } }] },
  ];

  it('keeps only terms of the classroom, and rewrites the page’s uses in that classroom only', async () => {
    db.termFindMany.mockResolvedValue([{ id: T1 }]);
    db.useDeleteMany.mockReturnValue('delete-op');
    db.useCreateMany.mockReturnValue('create-op');
    db.transaction.mockResolvedValue([]);
    await lexicon.recordTermUses({ classroomId: CLASSROOM, pageId: 'p1', blocks });
    expect(db.termFindMany).toHaveBeenCalledWith({
      where: { classroom_id: CLASSROOM, id: { in: [T1, T2] } },
      select: { id: true },
    });
    expect(db.useDeleteMany).toHaveBeenCalledWith({
      where: { page_id: { in: ['p1'] }, classroom_id: CLASSROOM },
    });
    expect(db.useCreateMany).toHaveBeenCalledWith({
      data: [{ term_id: T1, page_id: 'p1', classroom_id: CLASSROOM }],
      skipDuplicates: true,
    });
    expect(db.transaction).toHaveBeenCalledWith(['delete-op', 'create-op']);
  });

  it('counts a mark inside a locked section’s body', async () => {
    db.termFindMany.mockResolvedValue([{ id: T1 }]);
    db.transaction.mockResolvedValue([]);
    await lexicon.recordTermUses({
      classroomId: CLASSROOM,
      pageId: 'p1',
      blocks: [
        {
          id: 'locked-1',
          type: 'lockedSection',
          props: { title: 'Answers' },
          children: [
            { type: 'paragraph', content: [{ type: 'text', text: 'a', styles: { term: T1 } }] },
          ],
        },
      ],
    });
    expect(db.termFindMany).toHaveBeenCalledWith({
      where: { classroom_id: CLASSROOM, id: { in: [T1] } },
      select: { id: true },
    });
    expect(db.useCreateMany).toHaveBeenCalledWith({
      data: [{ term_id: T1, page_id: 'p1', classroom_id: CLASSROOM }],
      skipDuplicates: true,
    });
  });

  it('clears the page’s uses, without a term read, when it marks nothing', async () => {
    db.useDeleteMany.mockResolvedValue({ count: 2 });
    await lexicon.recordTermUses({ classroomId: CLASSROOM, pageId: 'p1', blocks: [] });
    expect(db.termFindMany).not.toHaveBeenCalled();
    expect(db.useDeleteMany).toHaveBeenCalledWith({
      where: { page_id: { in: ['p1'] }, classroom_id: CLASSROOM },
    });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('never throws: a failure is reported with ids only', async () => {
    db.termFindMany.mockRejectedValue(new Error('db down'));
    await expect(
      lexicon.recordTermUses({ classroomId: CLASSROOM, pageId: 'p1', blocks })
    ).resolves.toBeUndefined();
    expect(db.useDeleteMany).not.toHaveBeenCalled();
    expect(db.reportError).toHaveBeenCalledWith(expect.any(Error), {
      surface: 'lexicon.term_uses',
      level: 'warning',
      tags: { classroomId: CLASSROOM, pageId: 'p1' },
    });
  });

  it('reads the content.json wrapper and a bare array, and skips anything else', async () => {
    db.termFindMany.mockResolvedValue([]);
    db.useDeleteMany.mockResolvedValue({ count: 0 });

    await lexicon.recordTermUsesFromContent({
      classroomId: CLASSROOM,
      pageId: 'p1',
      content: JSON.stringify({ blocks, coverImage: null }),
    });
    expect(db.termFindMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { classroom_id: CLASSROOM, id: { in: [T1, T2] } } })
    );

    await lexicon.recordTermUsesFromContent({
      classroomId: CLASSROOM,
      pageId: 'p1',
      content: JSON.stringify(blocks),
    });
    expect(db.termFindMany).toHaveBeenCalledTimes(2);

    db.useDeleteMany.mockClear();
    db.termFindMany.mockClear();
    for (const content of ['not json', '{"html":"x"}', '', null, undefined, '42']) {
      await lexicon.recordTermUsesFromContent({ classroomId: CLASSROOM, pageId: 'p1', content });
    }
    // Nothing read, nothing cleared.
    expect(db.useDeleteMany).not.toHaveBeenCalled();
    expect(db.termFindMany).not.toHaveBeenCalled();
  });
});
