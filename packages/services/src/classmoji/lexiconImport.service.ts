/**
 * The class-to-class import's copy of a lexicon: the source classroom's terms
 * into the classroom the import made, and the pieces of the copy that wait on
 * later phases (the terms' modules, the pages that mark them).
 *
 * Read only by the import's background run (`packages/tasks`, the
 * `import-lexicon`, `import-content` and `import-modules` phases), which
 * re-verified the requester's OWNER or TEACHER membership of the source before
 * it started. Every id here comes from the job row the import wrote, and every
 * write is scoped to the target classroom.
 *
 * What is copied: each term's name, other names, definition, example, its
 * module where that module has a copy, and its "See also" terms where those
 * were copied. Never "Know it" ticks (each member's own state) or the source's
 * term uses ("Appears on" is built from the pushed pages instead).
 *
 * Audit: writes no rows of its own. The import's one `import_finished` row
 * counts the terms (`lexicon_terms`).
 */
import getPrisma from '@classmoji/database';
import { LEXICON_LIMITS } from '@classmoji/utils';

type SourceTermRow = {
  id: string;
  term: string;
  /** `lower(term)` as Postgres computes it: the unique index's key. */
  key: string;
  aliases: string[];
  definition: string;
  example: string | null;
  module_id: string | null;
  related_ids: string[];
};

export interface CopyTermsResult {
  /**
   * Every source term the new class has a term for → that term: the copies
   * (made now or by an earlier attempt) and the same-name terms adopted.
   */
  idMap: Record<string, string>;
  /** Terms this call created. */
  created: number;
  /** Source terms mapped to a term of the same name the class already had (not made by this import). */
  adopted: number;
  /** Source terms left out because the class's lexicon was full. */
  overLimit: number;
}

/**
 * Copy the source classroom's terms into the target, in one transaction under
 * the target's lexicon lock (the one `lexicon.createTerm` takes, so the cap
 * holds against a term someone defines in the new class meanwhile).
 *
 * Each source term, oldest first, is mapped to:
 *  1. the term `known` names, when the target still holds it (a retry);
 *  2. the term with its derived id (`deriveId`), when the target holds it (an
 *     earlier attempt whose map never reached the job row);
 *  3. a target term of the same name, whatever its case (the unique index's
 *     `lower(term)`, read from Postgres so the two cannot disagree): adopted,
 *     left as it is, so the copied pages' marks resolve and no duplicate is
 *     made;
 *  4. otherwise a new term with the derived id, while the lexicon has room;
 *     past `LEXICON_LIMITS.maxTermsPerClassroom` it is left out.
 *
 * A new term's module is the copy `modules` names, when it exists in the
 * target (null otherwise: `placeImportedTermModules` fills it in once the
 * modules phase has made the rest); its "See also" terms are the mapped ones
 * (a related term left out is dropped). `created_by_id` and `updated_by_id`
 * are the importer.
 */
export async function copyTermsForImport({
  sourceClassroomId,
  targetClassroomId,
  importedBy,
  deriveId,
  known = {},
  modules = {},
}: {
  sourceClassroomId: string;
  targetClassroomId: string;
  importedBy: string;
  deriveId: (sourceTermId: string) => string;
  known?: Readonly<Record<string, string>>;
  modules?: Readonly<Record<string, string>>;
}): Promise<CopyTermsResult> {
  if (sourceClassroomId === targetClassroomId) {
    throw new Error('lexiconImport: the source and target classrooms are the same');
  }
  const prisma = getPrisma();
  const sourceTerms = await prisma.$queryRaw<SourceTermRow[]>`
    SELECT id, term, lower(term) AS key, aliases, definition, example, module_id, related_ids
    FROM lexicon_terms
    WHERE classroom_id = ${sourceClassroomId}
    ORDER BY created_at ASC, id ASC`;
  if (sourceTerms.length === 0) return { idMap: {}, created: 0, adopted: 0, overLimit: 0 };

  // The target's copies of the source modules these terms name, as they exist now.
  const wantedModules = [
    ...new Set(
      sourceTerms.flatMap(row =>
        row.module_id && modules[row.module_id] ? [modules[row.module_id]] : []
      )
    ),
  ];
  const targetModules = new Set(
    wantedModules.length > 0
      ? (
          await prisma.module.findMany({
            where: { classroom_id: targetClassroomId, id: { in: wantedModules } },
            select: { id: true },
          })
        ).map(row => row.id)
      : []
  );

  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`lexicon-terms:${targetClassroomId}`}))`;
    const existing = await tx.$queryRaw<{ id: string; key: string }[]>`
      SELECT id, lower(term) AS key FROM lexicon_terms WHERE classroom_id = ${targetClassroomId}`;
    const targetIds = new Set(existing.map(row => row.id));
    const byKey = new Map(existing.map(row => [row.key, row.id]));

    const idMap: Record<string, string> = {};
    const toCreate: SourceTermRow[] = [];
    let adopted = 0;
    let overLimit = 0;
    let size = existing.length;
    for (const row of sourceTerms) {
      const earlier = known[row.id];
      if (earlier && targetIds.has(earlier)) {
        idMap[row.id] = earlier;
        continue;
      }
      const derived = deriveId(row.id);
      if (targetIds.has(derived)) {
        idMap[row.id] = derived;
        continue;
      }
      const sameName = byKey.get(row.key);
      if (sameName) {
        idMap[row.id] = sameName;
        adopted++;
        continue;
      }
      if (size >= LEXICON_LIMITS.maxTermsPerClassroom) {
        overLimit++;
        continue;
      }
      idMap[row.id] = derived;
      byKey.set(row.key, derived);
      toCreate.push(row);
      size++;
    }

    if (toCreate.length > 0) {
      await tx.lexiconTerm.createMany({
        data: toCreate.map(row => {
          const id = idMap[row.id];
          const related: string[] = [];
          for (const sourceId of row.related_ids) {
            const mapped = idMap[sourceId];
            if (mapped && mapped !== id && !related.includes(mapped)) related.push(mapped);
          }
          const module = row.module_id ? modules[row.module_id] : undefined;
          return {
            id,
            classroom_id: targetClassroomId,
            term: row.term,
            aliases: row.aliases,
            definition: row.definition,
            example: row.example,
            module_id: module && targetModules.has(module) ? module : null,
            related_ids: related.slice(0, LEXICON_LIMITS.maxRelated),
            created_by_id: importedBy,
            updated_by_id: importedBy,
          };
        }),
      });
    }
    return { idMap, created: toCreate.length, adopted, overLimit };
  });
}

/**
 * Give the terms this import created the module their source term names, once
 * the modules phase has copied it: only a term whose id is its derived one
 * (`deriveId`; never a term adopted by name, whose module its author chose)
 * and whose module is still unset (never one someone has set since). A
 * module with no copy leaves the term without one. Idempotent; answers how
 * many terms it changed.
 */
export async function placeImportedTermModules({
  sourceClassroomId,
  targetClassroomId,
  terms,
  modules,
  deriveId,
}: {
  sourceClassroomId: string;
  targetClassroomId: string;
  terms: Readonly<Record<string, string>>;
  modules: Readonly<Record<string, string>>;
  deriveId: (sourceTermId: string) => string;
}): Promise<number> {
  const sourceIds = Object.keys(terms).filter(id => terms[id] === deriveId(id));
  if (sourceIds.length === 0) return 0;
  const prisma = getPrisma();
  const sourceRows = await prisma.lexiconTerm.findMany({
    where: { classroom_id: sourceClassroomId, id: { in: sourceIds }, module_id: { not: null } },
    select: { id: true, module_id: true },
  });
  const byModule = new Map<string, string[]>();
  for (const row of sourceRows) {
    const module = row.module_id ? modules[row.module_id] : undefined;
    if (!module) continue;
    byModule.set(module, [...(byModule.get(module) ?? []), terms[row.id]]);
  }
  if (byModule.size === 0) return 0;
  const present = await prisma.module.findMany({
    where: { classroom_id: targetClassroomId, id: { in: [...byModule.keys()] } },
    select: { id: true },
  });
  let placed = 0;
  for (const { id: moduleId } of present) {
    const result = await prisma.lexiconTerm.updateMany({
      where: {
        classroom_id: targetClassroomId,
        id: { in: byModule.get(moduleId) ?? [] },
        module_id: null,
      },
      data: { module_id: moduleId },
    });
    placed += result.count;
  }
  return placed;
}

/**
 * Set which terms each copied page marks ("Appears on"), from the term ids the
 * pushed copy of each page holds: each page's rows replaced, only for pages
 * and terms of the target classroom (anything else is dropped). Idempotent.
 * Answers how many uses it wrote.
 */
export async function recordImportedTermUses({
  classroomId,
  uses,
}: {
  classroomId: string;
  uses: ReadonlyArray<{ pageId: string; termIds: readonly string[] }>;
}): Promise<number> {
  if (uses.length === 0) return 0;
  const prisma = getPrisma();
  const allTermIds = [...new Set(uses.flatMap(use => use.termIds))];
  const [pages, terms] = await Promise.all([
    prisma.page.findMany({
      where: { classroom_id: classroomId, id: { in: uses.map(use => use.pageId) } },
      select: { id: true },
    }),
    allTermIds.length > 0
      ? prisma.lexiconTerm.findMany({
          where: { classroom_id: classroomId, id: { in: allTermIds } },
          select: { id: true },
        })
      : Promise.resolve([] as { id: string }[]),
  ]);
  const pageIds = new Set(pages.map(page => page.id));
  const termIds = new Set(terms.map(term => term.id));
  const rows = uses.flatMap(use =>
    pageIds.has(use.pageId)
      ? [...new Set(use.termIds)]
          .filter(id => termIds.has(id))
          .map(termId => ({ term_id: termId, page_id: use.pageId, classroom_id: classroomId }))
      : []
  );
  await prisma.$transaction([
    prisma.lexiconTermUse.deleteMany({
      where: { classroom_id: classroomId, page_id: { in: [...pageIds] } },
    }),
    ...(rows.length > 0
      ? [prisma.lexiconTermUse.createMany({ data: rows, skipDuplicates: true })]
      : []),
  ]);
  return rows.length;
}
