/**
 * The class-to-class import's lexicon copy against a real Postgres: terms
 * copied with derived ids, "See also" remapped (a term left out dropped), a
 * same-name term in the target adopted (whatever its case, as the unique
 * index reads it), a retry that makes nothing twice, the lexicon cap, modules
 * filled in after the modules phase (only on the import's own terms), and the
 * copied pages' term uses.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms, terms, modules, pages).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';

import getPrisma from '@classmoji/database';
import { LEXICON_LIMITS } from '@classmoji/utils';

const lexiconImport = await import('../lexiconImport.service.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

/** A stable uuid-shaped id per (job, source id), like the import's derived ids. */
const derive = (job: string) => (sourceId: string) => {
  const hex = createHash('sha256').update(`${job}:term:${sourceId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

describe.skipIf(!RUN)('lexicon import copy (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId = '';
  let userId = '';
  let classN = 0;

  const makeClassroom = async () => {
    classN++;
    return (
      await prisma.classroom.create({
        data: {
          slug: `lexi-${classN}-${suite}`,
          git_org_id: orgId,
          name: `Lexicon import ${classN} ${suite}`,
          content_namespace: `lexi-${classN}-${suite}`,
          content_repo: `content-lexi-${classN}-${suite}`,
        },
        select: { id: true },
      })
    ).id;
  };
  const makeModule = async (classroomId: string, title: string) =>
    (
      await prisma.module.create({
        data: { classroom_id: classroomId, title: `${title} ${suite}` },
        select: { id: true },
      })
    ).id;
  const makeTerm = async (
    classroomId: string,
    term: string,
    extra: { module_id?: string | null; related_ids?: string[]; aliases?: string[] } = {}
  ) =>
    (
      await prisma.lexiconTerm.create({
        data: { classroom_id: classroomId, term, definition: `${term} means something`, ...extra },
        select: { id: true },
      })
    ).id;

  beforeAll(async () => {
    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `lexi-${suite}`,
          login: `lx-${suite}`,
          github_installation_id: `inst-${suite}`,
        },
      })
    ).id;
    userId = (
      await prisma.user.create({
        data: { email: `lexi-${suite}@example.test` },
        select: { id: true },
      })
    ).id;
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  });

  it('copies terms with derived ids, remaps "See also" and modules, adopts a same-name term', async () => {
    const source = await makeClassroom();
    const target = await makeClassroom();
    const jobId = randomUUID();
    const deriveId = derive(jobId);

    const week1 = await makeModule(source, 'Week 1');
    const week2 = await makeModule(source, 'Week 2');
    const scope = await makeTerm(source, 'Scope', { module_id: week1 });
    const closure = await makeTerm(source, 'Closure', {
      module_id: week2,
      aliases: ['closures'],
      related_ids: [scope],
    });
    const hoisting = await makeTerm(source, 'Hoisting', { related_ids: [closure, scope] });
    // The target already defines "closure" (lower case): adopted, never duplicated.
    const ownClosure = await makeTerm(target, 'closure');

    // Only Week 1 has a copy when the lexicon phase runs (the request made it).
    const week1Copy = await makeModule(target, 'Week 1');
    const result = await lexiconImport.copyTermsForImport({
      sourceClassroomId: source,
      targetClassroomId: target,
      importedBy: userId,
      deriveId,
      modules: { [week1]: week1Copy },
    });

    expect(result.created).toBe(2);
    expect(result.adopted).toBe(1);
    expect(result.overLimit).toBe(0);
    expect(result.idMap).toEqual({
      [scope]: deriveId(scope),
      [closure]: ownClosure,
      [hoisting]: deriveId(hoisting),
    });

    const rows = await prisma.lexiconTerm.findMany({
      where: { classroom_id: target },
      orderBy: { term: 'asc' },
    });
    expect(rows.map(r => r.term)).toEqual(['closure', 'Hoisting', 'Scope']);
    const scopeCopy = rows.find(r => r.term === 'Scope')!;
    expect(scopeCopy).toMatchObject({
      id: deriveId(scope),
      module_id: week1Copy,
      created_by_id: userId,
      updated_by_id: userId,
    });
    // "See also" through the map: the adopted term counts as copied.
    expect(rows.find(r => r.term === 'Hoisting')!.related_ids).toEqual([
      ownClosure,
      deriveId(scope),
    ]);
    // The adopted term is left exactly as it was.
    const adopted = rows.find(r => r.id === ownClosure)!;
    expect(adopted.aliases).toEqual([]);
    expect(adopted.created_by_id).toBeNull();

    // A retry (the map lost) makes nothing twice.
    const again = await lexiconImport.copyTermsForImport({
      sourceClassroomId: source,
      targetClassroomId: target,
      importedBy: userId,
      deriveId,
      modules: { [week1]: week1Copy },
    });
    expect(again.created).toBe(0);
    expect(again.idMap).toEqual(result.idMap);
    expect(await prisma.lexiconTerm.count({ where: { classroom_id: target } })).toBe(3);

    // After the modules phase: Week 2 has a copy. Only the import's own terms
    // with no module get one; the adopted term is never touched.
    const week2Copy = await makeModule(target, 'Week 2');
    const placed = await lexiconImport.placeImportedTermModules({
      sourceClassroomId: source,
      targetClassroomId: target,
      terms: result.idMap,
      modules: { [week1]: week1Copy, [week2]: week2Copy },
      deriveId,
    });
    expect(placed).toBe(0);
    expect((await prisma.lexiconTerm.findUnique({ where: { id: ownClosure } }))!.module_id).toBe(
      null
    );
  });

  it('fills in a module copied after the terms, and drops a related term left out', async () => {
    const source = await makeClassroom();
    const target = await makeClassroom();
    const deriveId = derive(randomUUID());
    const week3 = await makeModule(source, 'Week 3');
    const kept = await makeTerm(source, 'Recursion', { module_id: week3 });
    const left = await makeTerm(source, 'Iteration');
    await prisma.lexiconTerm.update({ where: { id: kept }, data: { related_ids: [left] } });

    // A full lexicon: room for one term only.
    const room = 1;
    const fill = LEXICON_LIMITS.maxTermsPerClassroom - room;
    await prisma.lexiconTerm.createMany({
      data: Array.from({ length: fill }, (_, i) => ({
        classroom_id: target,
        term: `filler ${i} ${suite}`,
        definition: 'x',
      })),
    });

    const result = await lexiconImport.copyTermsForImport({
      sourceClassroomId: source,
      targetClassroomId: target,
      importedBy: userId,
      deriveId,
    });
    // Oldest first: Recursion fits, Iteration is past the cap.
    expect(result).toMatchObject({ created: 1, overLimit: 1 });
    expect(result.idMap).toEqual({ [kept]: deriveId(kept) });
    const copy = await prisma.lexiconTerm.findUniqueOrThrow({ where: { id: deriveId(kept) } });
    expect(copy.related_ids).toEqual([]);
    expect(copy.module_id).toBeNull();

    const week3Copy = await makeModule(target, 'Week 3');
    const args = {
      sourceClassroomId: source,
      targetClassroomId: target,
      terms: result.idMap,
      modules: { [week3]: week3Copy },
      deriveId,
    };
    expect(await lexiconImport.placeImportedTermModules(args)).toBe(1);
    expect(
      (await prisma.lexiconTerm.findUniqueOrThrow({ where: { id: deriveId(kept) } })).module_id
    ).toBe(week3Copy);
    // Idempotent, and a module someone set since is kept.
    expect(await lexiconImport.placeImportedTermModules(args)).toBe(0);
  });

  it('records the copied pages’ term uses, only for this classroom’s pages and terms', async () => {
    const target = await makeClassroom();
    const other = await makeClassroom();
    const term = await makeTerm(target, 'Stack');
    const foreignTerm = await makeTerm(other, 'Queue');
    const page = async (classroomId: string, slug: string) =>
      (
        await prisma.page.create({
          data: {
            classroom_id: classroomId,
            title: `${slug} ${suite}`,
            content_path: `pages/${slug}-${suite}`,
            created_by: userId,
          },
          select: { id: true },
        })
      ).id;
    const mine = await page(target, 'mine');
    const theirs = await page(other, 'theirs');
    // A stale use the pushed copy no longer holds is replaced.
    await prisma.lexiconTermUse.create({
      data: { term_id: term, page_id: mine, classroom_id: target },
    });
    const stale = await makeTerm(target, 'Heap');
    await prisma.lexiconTermUse.create({
      data: { term_id: stale, page_id: mine, classroom_id: target },
    });

    const written = await lexiconImport.recordImportedTermUses({
      classroomId: target,
      uses: [
        { pageId: mine, termIds: [term, foreignTerm, term] },
        { pageId: theirs, termIds: [foreignTerm] },
      ],
    });
    expect(written).toBe(1);
    const uses = await prisma.lexiconTermUse.findMany({
      where: { page_id: { in: [mine, theirs] } },
      select: { term_id: true, page_id: true, classroom_id: true },
    });
    expect(uses).toEqual([{ term_id: term, page_id: mine, classroom_id: target }]);
  });
});
