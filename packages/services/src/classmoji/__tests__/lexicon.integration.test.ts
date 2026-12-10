/**
 * lexicon.service against a REAL Postgres.
 *
 * Two classrooms (X and Y) with an owner, a teacher, an assistant, two
 * students and a pending student each. Every assertion is about who sees what
 * and what is written: a term of Y is NOT_FOUND in X and never resolves there
 * (cards, uses, related terms, modules); "Know it" is per user; the viewer rule
 * per role, invite state and role ceiling; drafts and unpublished modules stay
 * with those who see drafts; the term is unique per classroom whatever its
 * case (the hand-written index); search is plain text (`%`, `_`, `\` are not
 * wildcards); the cap; and audit rows only for changes, without the text.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll by
 * deleting the git organization (cascades classrooms → terms, pages, rows),
 * then the users. Nothing is truncated. Skipped unless DATABASE_URL names a
 * LOCAL, non-shared database, like the other integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Role } from '@classmoji/database/client';

import getPrisma from '@classmoji/database';
import * as lexicon from '../lexicon.service.ts';
import type { AuditActor } from '../audit.service.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('lexicon.service (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;

  type Fixture = {
    classroomId: string;
    owner: string;
    teacher: string;
    assistant: string;
    studentA: string;
    studentB: string;
    pending: string;
    publishedPage: string;
    draftPage: string;
    publishedModule: string;
    hiddenModule: string;
  };
  let X: Fixture;
  let Y: Fixture;

  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        name: `Lexicon ${label} ${suite}`,
        email: `lexicon-${suite}-${label}@example.test`,
      },
    });
    userIds.push(user.id);
    return user.id;
  };

  const join = (classroomId: string, userId: string, role: Role, accepted = true) =>
    prisma.classroomMembership.create({
      data: { classroom_id: classroomId, user_id: userId, role, has_accepted_invite: accepted },
    });

  const makeClassroom = async (tag: string): Promise<Fixture> => {
    const classroom = await prisma.classroom.create({
      data: {
        slug: `lexicon-${suite}-${tag}`,
        git_org_id: orgId,
        name: `Lexicon ${tag} ${suite}`,
        content_namespace: `lexicon-${suite}-${tag}`,
        content_repo: `content-lexicon-${suite}-${tag}`,
      },
    });
    const ids = {
      owner: await makeUser(`${tag}-owner`),
      teacher: await makeUser(`${tag}-teacher`),
      assistant: await makeUser(`${tag}-assistant`),
      studentA: await makeUser(`${tag}-a`),
      studentB: await makeUser(`${tag}-b`),
      pending: await makeUser(`${tag}-pending`),
    };
    await join(classroom.id, ids.owner, 'OWNER');
    await join(classroom.id, ids.teacher, 'TEACHER');
    await join(classroom.id, ids.assistant, 'ASSISTANT');
    await join(classroom.id, ids.studentA, 'STUDENT');
    await join(classroom.id, ids.studentB, 'STUDENT');
    await join(classroom.id, ids.pending, 'STUDENT', false);

    const page = (title: string, is_draft: boolean) =>
      prisma.page.create({
        data: {
          classroom_id: classroom.id,
          title: `${title} ${tag} ${suite}`,
          content_path: `pages/${title.toLowerCase()}-${tag}-${suite}`,
          created_by: ids.owner,
          is_draft,
        },
        select: { id: true },
      });
    const module = (title: string, is_published: boolean) =>
      prisma.module.create({
        data: { classroom_id: classroom.id, title: `${title} ${tag}`, is_published },
        select: { id: true },
      });
    return {
      classroomId: classroom.id,
      ...ids,
      publishedPage: (await page('Published', false)).id,
      draftPage: (await page('Draft', true)).id,
      publishedModule: (await module('Week 1', true)).id,
      hiddenModule: (await module('Week 9', false)).id,
    };
  };

  const actor = (userId: string, role: Role = 'OWNER'): AuditActor => ({
    userId,
    role,
    tool: 'lexicon_test',
  });

  const viewerOf = (userId: string, fx: Fixture = X, roleCeiling?: Role) =>
    lexicon.lexiconViewer({ userId, classroomId: fx.classroomId, roleCeiling });

  const lexiconRows = (classroomId: string) =>
    prisma.auditLog.findMany({
      where: { classroom_id: classroomId, resource_type: 'LEXICON' },
      orderBy: { timestamp: 'asc' },
    });

  const codeOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (lexicon.isLexiconError(error)) return error.code;
      throw error;
    }
    return 'resolved';
  };

  /** The LexiconError a call refused with (code and `otherClassroom`), or 'resolved'. */
  const refusalOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (lexicon.isLexiconError(error)) {
        return { code: error.code, otherClassroom: error.otherClassroom };
      }
      throw error;
    }
    return 'resolved';
  };

  const marked = (...ids: string[]) =>
    ids.map(id => ({
      type: 'paragraph',
      content: [{ type: 'text', text: 'word', styles: { term: id } }],
      children: [],
    }));

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `lexicon-${suite}`, login: `lexicon-org-${suite}` },
    });
    orgId = org.id;
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('reads the viewer per role, invite state and ceiling', async () => {
    for (const userId of [X.owner, X.teacher, X.assistant]) {
      expect(await viewerOf(userId)).toMatchObject({
        canRead: true,
        canWrite: true,
        canKnow: true,
        seesDrafts: true,
      });
    }
    expect(await viewerOf(X.studentA)).toEqual({
      role: 'STUDENT',
      acceptedRole: 'STUDENT',
      canRead: true,
      canWrite: false,
      canKnow: true,
      seesDrafts: false,
    });
    expect(await viewerOf(X.pending)).toMatchObject({
      role: 'STUDENT',
      acceptedRole: null,
      canRead: true,
      canWrite: false,
      canKnow: false,
    });
    expect(await viewerOf(X.owner, X, 'STUDENT')).toMatchObject({
      role: 'STUDENT',
      canWrite: false,
      seesDrafts: false,
    });
    // A member of Y is nobody in X.
    expect(await viewerOf(Y.owner)).toMatchObject({ role: null, canRead: false, canWrite: false });
  });

  let closureId: string;
  let scopeY: string;

  it('creates a term, writes one CREATE row without the definition, and keeps the term unique whatever its case', async () => {
    const created = await lexicon.createTerm({
      classroomId: X.classroomId,
      input: {
        term: 'Closure',
        definition: 'SECRET-DEFINITION a function bundled with its scope.',
        aliases: ['closures'],
        example: 'const add = a => b => a + b;',
        module_id: X.publishedModule,
      },
      actor: actor(X.owner),
    });
    closureId = created.id;
    expect(created).toMatchObject({
      term: 'Closure',
      aliases: ['closures'],
      module: { id: X.publishedModule },
      related: [],
      known: false,
      pages: [],
      audit: { written: 1, missed: 0 },
    });

    expect(
      await codeOf(
        lexicon.createTerm({
          classroomId: X.classroomId,
          input: { term: 'CLOSURE', definition: 'again' },
          actor: actor(X.owner),
        })
      )
    ).toBe('DUPLICATE_TERM');

    // Another classroom may have the same term.
    const y = await lexicon.createTerm({
      classroomId: Y.classroomId,
      input: { term: 'closure', definition: 'Y’s closure' },
      actor: actor(Y.owner),
    });
    scopeY = y.id;

    const rows = await lexiconRows(X.classroomId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: X.owner,
      role: 'OWNER',
      action: 'CREATE',
      resource_id: closureId,
    });
    const data = rows[0]!.data as Record<string, unknown>;
    expect(data).toMatchObject({
      tool: 'lexicon_test',
      term_id: closureId,
      term: 'Closure',
      alias_count: 1,
    });
    expect(JSON.stringify(data)).not.toContain('SECRET-DEFINITION');
    expect(JSON.stringify(data)).not.toContain('const add');
  });

  it('answers DUPLICATE_TERM for one of two concurrent creates of the same term', async () => {
    const make = () =>
      codeOf(
        lexicon.createTerm({
          classroomId: X.classroomId,
          input: { term: `Race ${suite}`, definition: 'd' },
          actor: null,
        })
      );
    const outcomes = await Promise.all([make(), make()]);
    expect(outcomes.sort()).toEqual(['DUPLICATE_TERM', 'resolved']);
    const race = await prisma.lexiconTerm.findFirst({
      where: { classroom_id: X.classroomId, term: `Race ${suite}` },
    });
    await lexicon.deleteTerm({ classroomId: X.classroomId, termId: race!.id, actor: null });
  });

  it('refuses a module or related term of another classroom, and says so apart from a missing one', async () => {
    const create = (input: Partial<lexicon.LexiconTermInput>) =>
      refusalOf(
        lexicon.createTerm({
          classroomId: X.classroomId,
          input: { term: 'Scope', definition: 'd', ...input },
          actor: null,
        })
      );
    // Another classroom's module or term: INVALID, marked otherClassroom.
    expect(await create({ module_id: Y.publishedModule })).toEqual({
      code: 'INVALID',
      otherClassroom: true,
    });
    expect(await create({ related_ids: [scopeY] })).toEqual({
      code: 'INVALID',
      otherClassroom: true,
    });
    expect(await create({ related_ids: [closureId, scopeY] })).toEqual({
      code: 'INVALID',
      otherClassroom: true,
    });
    // No such row anywhere: the same refusal, not marked.
    expect(await create({ module_id: randomUUID() })).toEqual({
      code: 'INVALID',
      otherClassroom: undefined,
    });
    expect(await create({ related_ids: [randomUUID()] })).toEqual({
      code: 'INVALID',
      otherClassroom: undefined,
    });
    // The classroom's own module and term are taken.
    const own = await lexicon.createTerm({
      classroomId: X.classroomId,
      input: {
        term: `Own ${suite}`,
        definition: 'd',
        module_id: X.publishedModule,
        related_ids: [closureId],
      },
      actor: null,
    });
    expect(own).toMatchObject({
      module: { id: X.publishedModule },
      related: [{ id: closureId, term: 'Closure' }],
    });
    await lexicon.deleteTerm({ classroomId: X.classroomId, termId: own.id, actor: null });
  });

  it('answers NOT_FOUND for a term of another classroom, on every read and write', async () => {
    const owner = await viewerOf(X.owner);
    expect(
      await lexicon.getTerm({ classroomId: X.classroomId, termId: scopeY, viewer: owner })
    ).toBeNull();
    // Marked otherClassroom; an id of no term answers the same, unmarked.
    expect(
      await refusalOf(
        lexicon.updateTerm({
          classroomId: X.classroomId,
          termId: scopeY,
          input: { definition: 'x' },
          actor: null,
        })
      )
    ).toEqual({ code: 'NOT_FOUND', otherClassroom: true });
    expect(
      await refusalOf(
        lexicon.setKnown({
          classroomId: X.classroomId,
          termId: scopeY,
          userId: X.studentA,
          known: true,
          actor: null,
        })
      )
    ).toEqual({ code: 'NOT_FOUND', otherClassroom: true });
    expect(
      await refusalOf(
        lexicon.updateTerm({
          classroomId: X.classroomId,
          termId: randomUUID(),
          input: { definition: 'x' },
          actor: null,
        })
      )
    ).toEqual({ code: 'NOT_FOUND', otherClassroom: undefined });
    // A delete answers both alike, `otherClassroom` marking the foreign one.
    expect(
      await lexicon.deleteTerm({
        classroomId: X.classroomId,
        termId: scopeY,
        actor: actor(X.owner),
      })
    ).toEqual({
      deleted: false,
      usedOnPages: 0,
      otherClassroom: true,
      audit: { written: 0, missed: 0 },
    });
    expect(
      await lexicon.deleteTerm({
        classroomId: X.classroomId,
        termId: randomUUID(),
        actor: actor(X.owner),
      })
    ).toEqual({
      deleted: false,
      usedOnPages: 0,
      audit: { written: 0, missed: 0 },
    });
    expect(await prisma.lexiconTerm.count({ where: { id: scopeY } })).toBe(1);

    // A null viewer: this classroom's terms only, definitions without a
    // module or study state.
    const cards = await lexicon.cardsForPage({
      classroomId: X.classroomId,
      termIds: [closureId, scopeY],
      viewer: null,
    });
    expect(Object.keys(cards)).toEqual([closureId]);
    expect(cards[closureId]).toMatchObject({ term: 'Closure', moduleTitle: null });
    expect(cards[closureId]).not.toHaveProperty('known');
  });

  it('records the uses of terms of the page’s own classroom only, and filters pages by what the viewer may open', async () => {
    await lexicon.recordTermUses({
      classroomId: X.classroomId,
      pageId: X.publishedPage,
      blocks: marked(closureId, scopeY),
    });
    await lexicon.recordTermUses({
      classroomId: X.classroomId,
      pageId: X.draftPage,
      blocks: marked(closureId),
    });
    const uses = await prisma.lexiconTermUse.findMany({
      where: { term_id: { in: [closureId, scopeY] } },
      select: { term_id: true, page_id: true, classroom_id: true },
    });
    expect(uses.sort((a, b) => a.page_id.localeCompare(b.page_id))).toEqual(
      [
        { term_id: closureId, page_id: X.publishedPage, classroom_id: X.classroomId },
        { term_id: closureId, page_id: X.draftPage, classroom_id: X.classroomId },
      ].sort((a, b) => a.page_id.localeCompare(b.page_id))
    );

    const student = await lexicon.getTerm({
      classroomId: X.classroomId,
      termId: closureId,
      viewer: await viewerOf(X.studentA),
      userId: X.studentA,
    });
    expect(student?.pages.map(p => p.id)).toEqual([X.publishedPage]);
    const assistant = await lexicon.getTerm({
      classroomId: X.classroomId,
      termId: closureId,
      viewer: await viewerOf(X.assistant),
      userId: X.assistant,
    });
    expect(assistant?.pages.map(p => p.id).sort()).toEqual([X.publishedPage, X.draftPage].sort());

    // A mark only inside a locked section's body still records a use, so
    // "Appears on" names the page (its body stays locked on the page itself).
    await lexicon.recordTermUses({
      classroomId: X.classroomId,
      pageId: X.draftPage,
      blocks: [
        {
          id: 'locked-1',
          type: 'lockedSection',
          props: { title: 'Answers' },
          content: [],
          children: marked(closureId),
        },
      ],
    });
    expect(
      await prisma.lexiconTermUse.findMany({
        where: { page_id: X.draftPage },
        select: { term_id: true },
      })
    ).toEqual([{ term_id: closureId }]);

    // A save that drops the mark rewrites the page's uses.
    await lexicon.recordTermUses({ classroomId: X.classroomId, pageId: X.draftPage, blocks: [] });
    expect(await prisma.lexiconTermUse.count({ where: { page_id: X.draftPage } })).toBe(0);

    // Rewriting is scoped by the classroom named: X's classroom with Y's page
    // clears none of Y's uses.
    await lexicon.recordTermUses({
      classroomId: Y.classroomId,
      pageId: Y.publishedPage,
      blocks: marked(scopeY),
    });
    await lexicon.recordTermUses({
      classroomId: X.classroomId,
      pageId: Y.publishedPage,
      blocks: [],
    });
    expect(
      await prisma.lexiconTermUse.findMany({
        where: { page_id: Y.publishedPage },
        select: { term_id: true, classroom_id: true },
      })
    ).toEqual([{ term_id: scopeY, classroom_id: Y.classroomId }]);
  });

  it('keeps "Know it" per user, writes rows only on change, and never for a pending member’s view', async () => {
    const before = (await lexiconRows(X.classroomId)).length;
    const set = (userId: string, known: boolean) =>
      lexicon.setKnown({
        classroomId: X.classroomId,
        termId: closureId,
        userId,
        known,
        actor: actor(userId, 'STUDENT'),
      });
    expect(await set(X.studentA, true)).toMatchObject({ changed: true, audit: { written: 1 } });
    expect(await set(X.studentA, true)).toMatchObject({ changed: false, audit: { written: 0 } });

    const view = (userId: string) =>
      viewerOf(userId).then(viewer =>
        lexicon.getTerm({ classroomId: X.classroomId, termId: closureId, viewer, userId })
      );
    expect((await view(X.studentA))?.known).toBe(true);
    expect((await view(X.studentB))?.known).toBe(false);
    expect((await view(X.pending))?.known).toBeNull();

    const cardsFor = async (userId: string) =>
      (
        await lexicon.cardsForPage({
          classroomId: X.classroomId,
          termIds: [closureId],
          viewer: await viewerOf(userId),
          userId,
        })
      )[closureId];
    expect((await cardsFor(X.studentA))?.known).toBe(true);
    expect((await cardsFor(X.studentB))?.known).toBe(false);
    // A pending member gets no study state, and neither does a user id
    // handed in without a viewer.
    expect(await cardsFor(X.pending)).not.toHaveProperty('known');
    expect(
      (
        await lexicon.cardsForPage({
          classroomId: X.classroomId,
          termIds: [closureId],
          viewer: null,
          userId: X.studentA,
        })
      )[closureId]
    ).not.toHaveProperty('known');

    expect(await set(X.studentA, false)).toMatchObject({ changed: true });
    expect(await set(X.studentA, false)).toMatchObject({ changed: false });

    const rows = (await lexiconRows(X.classroomId)).slice(before);
    expect(rows.map(row => row.action)).toEqual(['CREATE', 'DELETE']);
    expect(rows.every(row => row.user_id === X.studentA && row.resource_id === closureId)).toBe(
      true
    );
  });

  it('shows an unpublished module only to those who see drafts', async () => {
    const hidden = await lexicon.createTerm({
      classroomId: X.classroomId,
      input: { term: 'Hoisting', definition: 'Declarations move up.', module_id: X.hiddenModule },
      actor: null,
    });
    const student = await viewerOf(X.studentA);
    const owner = await viewerOf(X.owner);
    expect(
      (await lexicon.getTerm({ classroomId: X.classroomId, termId: hidden.id, viewer: student }))
        ?.module
    ).toBeNull();
    expect(
      (await lexicon.getTerm({ classroomId: X.classroomId, termId: hidden.id, viewer: owner }))
        ?.module
    ).toEqual({ id: X.hiddenModule, title: 'Week 9 x' });
    const cardModule = async (viewer: lexicon.LexiconViewer | null) =>
      (await lexicon.cardsForPage({ classroomId: X.classroomId, termIds: [hidden.id], viewer }))[
        hidden.id
      ]?.moduleTitle;
    expect(await cardModule(null)).toBeNull();
    expect(await cardModule(student)).toBeNull();
    expect(await cardModule(owner)).toBe('Week 9 x');
    expect(
      await lexicon.listTerms({
        classroomId: X.classroomId,
        viewer: student,
        moduleId: X.hiddenModule,
      })
    ).toEqual({ total: 0, terms: [] });
    expect(
      (
        await lexicon.listTerms({
          classroomId: X.classroomId,
          viewer: owner,
          moduleId: X.hiddenModule,
        })
      ).terms.map(t => t.term)
    ).toEqual(['Hoisting']);
  });

  it('an owner clamped to STUDENT (the Lexicon page under the host’s ceiling) sees a student’s lexicon', async () => {
    const term = await lexicon.createTerm({
      classroomId: X.classroomId,
      input: {
        term: `Clamped ${suite}`,
        definition: 'd',
        module_id: X.hiddenModule,
      },
      actor: null,
    });
    await lexicon.recordTermUses({
      classroomId: X.classroomId,
      pageId: X.publishedPage,
      // The page keeps the mark the other cases read.
      blocks: marked(closureId, term.id),
    });
    await lexicon.recordTermUses({
      classroomId: X.classroomId,
      pageId: X.draftPage,
      blocks: marked(term.id),
    });
    const viewOf = async (viewer: lexicon.LexiconViewer) =>
      (
        await lexicon.listTerms({
          classroomId: X.classroomId,
          viewer,
          userId: X.owner,
        })
      ).terms.find(t => t.id === term.id);

    const clamped = await viewerOf(X.owner, X, 'STUDENT');
    expect(clamped).toMatchObject({
      role: 'STUDENT',
      canWrite: false,
      seesDrafts: false,
    });
    const asStudent = await viewOf(clamped);
    expect(asStudent?.pages.map(p => p.id)).toEqual([X.publishedPage]);
    expect(asStudent?.module).toBeNull();

    // Unclamped, the same owner sees the draft page and the unpublished module.
    const asOwner = await viewOf(await viewerOf(X.owner));
    expect(asOwner?.pages.map(p => p.id).sort()).toEqual([X.publishedPage, X.draftPage].sort());
    expect(asOwner?.module).toEqual({ id: X.hiddenModule, title: 'Week 9 x' });

    await lexicon.deleteTerm({
      classroomId: X.classroomId,
      termId: term.id,
      actor: null,
    });
    await lexicon.recordTermUses({
      classroomId: X.classroomId,
      pageId: X.draftPage,
      blocks: [],
    });
  });

  it("lets a page save add a mark of its own classroom's term only (assertTermMarksAddable)", async () => {
    const add = (classroomId: string, incoming: unknown, held: unknown = null) =>
      lexicon.assertTermMarksAddable({ classroomId, incoming, held });
    const refusal = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (error) {
        if (error instanceof lexicon.PageTermNotInClassroomError) {
          return { code: error.code, otherClassroom: error.otherClassroom === true };
        }
        throw error;
      }
      return 'resolved';
    };
    // X's own term: added freely.
    expect(await refusal(add(X.classroomId, marked(closureId)))).toBe('resolved');
    // Y's term in X: refused, and said apart from a missing id (same code).
    expect(await refusal(add(X.classroomId, marked(scopeY)))).toEqual({
      code: 'UNKNOWN_TERM',
      otherClassroom: true,
    });
    expect(await refusal(add(X.classroomId, marked(randomUUID())))).toEqual({
      code: 'UNKNOWN_TERM',
      otherClassroom: false,
    });
    // The same id, the other way round: Y's own.
    expect(await refusal(add(Y.classroomId, marked(scopeY)))).toBe('resolved');
    // Held marks pass whatever they name, a deleted term's included.
    const gone = randomUUID();
    expect(await refusal(add(X.classroomId, marked(scopeY, gone), marked(gone, scopeY)))).toBe(
      'resolved'
    );
    // One unknown id among own ones refuses the whole save.
    expect(await refusal(add(X.classroomId, marked(closureId, scopeY)))).toMatchObject({
      code: 'UNKNOWN_TERM',
    });
  });

  it('lists the classroom’s terms as cards for an editor: A to Z, searched, capped, no "Know it"', async () => {
    const teacher = await viewerOf(X.teacher);
    const all = await lexicon.listCards({ classroomId: X.classroomId, viewer: teacher });
    expect(all.length).toBeGreaterThan(0);
    expect(all.map(card => card.term)).toEqual(
      [...all.map(card => card.term)].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: 'base' })
      )
    );
    for (const card of all) expect(card).not.toHaveProperty('known');
    expect(all.some(card => card.id === scopeY)).toBe(false);
    const found = await lexicon.listCards({
      classroomId: X.classroomId,
      viewer: teacher,
      q: 'closure',
    });
    expect(found.map(card => card.id)).toContain(closureId);
    expect(
      await lexicon.listCards({ classroomId: X.classroomId, viewer: teacher, limit: 1 })
    ).toHaveLength(1);
    // A stranger to X: nothing.
    expect(
      await lexicon.listCards({ classroomId: X.classroomId, viewer: await viewerOf(Y.teacher) })
    ).toEqual([]);
  });

  it("says whether a classroom has a term, reading that classroom's terms only", async () => {
    expect(await lexicon.hasTerms({ classroomId: X.classroomId })).toBe(true);
    // A classroom with no term of its own is not answered by X's or Y's.
    const empty = await makeClassroom('none');
    expect(await lexicon.hasTerms({ classroomId: empty.classroomId })).toBe(false);
    const t = await lexicon.createTerm({
      classroomId: empty.classroomId,
      input: { term: `Only ${suite}`, definition: 'd' },
      actor: null,
    });
    expect(await lexicon.hasTerms({ classroomId: empty.classroomId })).toBe(true);
    expect(await lexicon.countTerms({ classroomId: empty.classroomId })).toBe(1);
    await lexicon.deleteTerm({
      classroomId: empty.classroomId,
      termId: t.id,
      actor: null,
    });
    expect(await lexicon.hasTerms({ classroomId: empty.classroomId })).toBe(false);
    expect(await lexicon.countTerms({ classroomId: empty.classroomId })).toBe(0);
  });

  it("lists a classroom's modules for the term form: drafts included, in order, that classroom's only", async () => {
    expect(await lexicon.moduleChoices({ classroomId: X.classroomId })).toEqual([
      { id: X.publishedModule, title: 'Week 1 x' },
      { id: X.hiddenModule, title: 'Week 9 x' },
    ]);
    expect((await lexicon.moduleChoices({ classroomId: Y.classroomId })).map(m => m.id)).toEqual([
      Y.publishedModule,
      Y.hiddenModule,
    ]);
  });

  it('searches term, other names and definition as plain text, A to Z', async () => {
    const make = (term: string, definition: string, aliases: string[] = []) =>
      lexicon.createTerm({
        classroomId: X.classroomId,
        input: { term, definition, aliases },
        actor: null,
      });
    await make('100% coverage', 'Every line runs.');
    await make('snake_case', 'Words joined by underscores.');
    await make('Escape', 'A path like C:\\temp.', ['backslash']);
    await make('abc', 'Letters a b c.', ['alphabet']);

    const student = await viewerOf(X.studentA);
    const search = async (q: string) =>
      (await lexicon.listTerms({ classroomId: X.classroomId, viewer: student, q })).terms.map(
        t => t.term
      );

    expect(await search('%')).toEqual(['100% coverage']);
    expect(await search('_')).toEqual(['snake_case']);
    expect(await search('a_c')).toEqual([]);
    expect(await search('\\')).toEqual(['Escape']);
    expect(await search('ALPHA')).toEqual(['abc']);
    expect(await search('bundled')).toEqual(['Closure']);
    expect(await search('closures')).toEqual(['Closure']);
    expect(await search('')).toEqual([
      '100% coverage',
      'abc',
      'Closure',
      'Escape',
      'Hoisting',
      'snake_case',
    ]);
    // Paged A to Z, the total counting every match.
    const page = await lexicon.listTerms({
      classroomId: X.classroomId,
      viewer: student,
      limit: 2,
      offset: 1,
    });
    expect(page.total).toBe(6);
    expect(page.terms.map(t => t.term)).toEqual(['abc', 'Closure']);
    expect(
      (await lexicon.listTerms({ classroomId: X.classroomId, viewer: student, offset: 6 })).terms
    ).toEqual([]);
    // A non-member reads nothing.
    expect(
      await lexicon.listTerms({ classroomId: X.classroomId, viewer: await viewerOf(Y.owner) })
    ).toEqual({ total: 0, terms: [] });
  });

  it('updates only what changed, writes no row for a no-op, and keeps uniqueness on rename', async () => {
    const before = (await lexiconRows(X.classroomId)).length;
    const same = await lexicon.updateTerm({
      classroomId: X.classroomId,
      termId: closureId,
      input: { term: 'Closure', aliases: ['Closures'] },
      actor: actor(X.teacher, 'TEACHER'),
    });
    // 'Closures' differs from 'closures' only in case: the alias list changes.
    expect(same.changed).toBe(true);
    const noop = await lexicon.updateTerm({
      classroomId: X.classroomId,
      termId: closureId,
      input: { aliases: ['Closures'] },
      actor: actor(X.teacher, 'TEACHER'),
    });
    expect(noop).toMatchObject({ changed: false, audit: { written: 0 } });

    expect(
      await codeOf(
        lexicon.updateTerm({
          classroomId: X.classroomId,
          termId: closureId,
          input: { term: 'hoisting' },
          actor: actor(X.teacher, 'TEACHER'),
        })
      )
    ).toBe('DUPLICATE_TERM');

    const rows = (await lexiconRows(X.classroomId)).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'UPDATE', user_id: X.teacher, resource_id: closureId });
    const data = rows[0]!.data as Record<string, unknown>;
    expect(data.fields).toEqual(['aliases']);
    expect(JSON.stringify(data)).not.toContain('Closures');
    expect(JSON.stringify(data)).not.toContain('SECRET-DEFINITION');
  });

  it('deletes a term: counts its pages, ticks and See also changes, one DELETE row', async () => {
    await lexicon.setKnown({
      classroomId: X.classroomId,
      termId: closureId,
      userId: X.studentB,
      known: true,
      actor: null,
    });
    const other = await lexicon.createTerm({
      classroomId: X.classroomId,
      input: { term: 'Lexical scope', definition: 'd', related_ids: [closureId] },
      actor: null,
    });
    expect(other.related).toEqual([{ id: closureId, term: 'Closure' }]);
    const before = (await lexiconRows(X.classroomId)).length;

    const result = await lexicon.deleteTerm({
      classroomId: X.classroomId,
      termId: closureId,
      actor: actor(X.owner),
    });
    expect(result).toMatchObject({ deleted: true, usedOnPages: 1, audit: { written: 1 } });
    expect(
      await lexicon.deleteTerm({
        classroomId: X.classroomId,
        termId: closureId,
        actor: actor(X.owner),
      })
    ).toMatchObject({
      deleted: false,
      audit: { written: 0 },
    });
    const row = await prisma.lexiconTerm.findUnique({
      where: { id: other.id },
      select: { related_ids: true },
    });
    expect(row?.related_ids).toEqual([]);
    expect(await prisma.lexiconTermUse.count({ where: { term_id: closureId } })).toBe(0);

    const rows = (await lexiconRows(X.classroomId)).slice(before);
    expect(rows.map(r => [r.action, r.resource_id])).toEqual([['DELETE', closureId]]);
    expect(rows[0]!.data).toMatchObject({
      used_on_pages: 1,
      knows_removed: 1,
      related_terms_updated: 1,
    });
    expect(await prisma.lexiconTermKnow.count({ where: { term_id: closureId } })).toBe(0);
    // Y's term of the same name is untouched.
    expect(await prisma.lexiconTerm.count({ where: { id: scopeY } })).toBe(1);
  });

  it('writes no row with actor null', async () => {
    const before = (await lexiconRows(X.classroomId)).length;
    const t = await lexicon.createTerm({
      classroomId: X.classroomId,
      input: { term: `Silent ${suite}`, definition: 'd' },
      actor: null,
    });
    await lexicon.updateTerm({
      classroomId: X.classroomId,
      termId: t.id,
      input: { definition: 'e' },
      actor: null,
    });
    await lexicon.deleteTerm({ classroomId: X.classroomId, termId: t.id, actor: null });
    expect(await lexiconRows(X.classroomId)).toHaveLength(before);
  });

  it('stops at 500 terms with LIMIT', async () => {
    const count = await prisma.lexiconTerm.count({ where: { classroom_id: Y.classroomId } });
    await prisma.lexiconTerm.createMany({
      data: Array.from({ length: 500 - count }, (_, i) => ({
        classroom_id: Y.classroomId,
        term: `filler ${i}`,
        definition: 'd',
      })),
    });
    expect(
      await codeOf(
        lexicon.createTerm({
          classroomId: Y.classroomId,
          input: { term: 'one too many', definition: 'd' },
          actor: null,
        })
      )
    ).toBe('LIMIT');
  });

  it('lets only one of two concurrent creates take the last place under the cap', async () => {
    const filler = await prisma.lexiconTerm.findFirst({
      where: { classroom_id: Y.classroomId, term: { startsWith: 'filler ' } },
      select: { id: true },
    });
    await prisma.lexiconTerm.delete({ where: { id: filler!.id } });
    const make = (term: string) =>
      codeOf(
        lexicon.createTerm({
          classroomId: Y.classroomId,
          input: { term, definition: 'd' },
          actor: null,
        })
      );
    const outcomes = await Promise.all([make('last one a'), make('last one b')]);
    expect(outcomes.sort()).toEqual(['LIMIT', 'resolved']);
    expect(await prisma.lexiconTerm.count({ where: { classroom_id: Y.classroomId } })).toBe(500);
  });
});
