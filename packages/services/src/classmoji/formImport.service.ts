/**
 * Class-to-class import of forms: each form's DEFINITION and its FORM
 * assignment, never anything a person gave it.
 *
 * Copied, per source form: the form row's own settings (title, slug,
 * description, access, how many responses a person may give, the response
 * cap, partial saving, the confirmation email) and its working field list
 * (`draft_fields`), as a DRAFT the owner publishes when ready; and its FORM
 * assignment (weight, extra credit, tokens per hour, description), unpublished,
 * its dates stripped, in the target's counterpart of its module.
 *
 * Never copied: responses (`form_responses`) and their magic links
 * (`form_magic_tokens`), the published revisions (`form_revisions`: each holds
 * the roster of its day, and responses point at them), team sets and their
 * runs (built from responses), the closing date, and the source's roster: every
 * `roster_select` keeps an empty option list, which publishing fills from the
 * target's own roster, as it does for any draft.
 *
 * A definition's text is plain text on every surface that shows it (the fill
 * page, the builder, the answer views), so it holds no link or media reference
 * to rewrite. The ids it can hold are a field's own (`options_from`, kept as
 * they are) and a peer review's scope: a team tag, mapped by name onto the
 * target's tag (made when missing), or a repository, mapped onto its copy. A
 * scope that cannot be mapped covers the whole class instead
 * (`widenedScopeForms` names those forms, for the server log; the import says
 * so with a fixed note): a source id never lands in the target.
 */
import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import { titleToIdentifier } from '@classmoji/utils';
import { ensureTargetModule } from './repositoryImport.service.ts';

/** Source id → copy id, as the import knows them before forms are copied. */
export interface FormImportIdMaps {
  /** Repositories the repository copy made (a peer review scoped to one maps through it). */
  repositories: Readonly<Record<string, string>>;
  /** Source module → the target module the repository copy already made for it. */
  modules: Readonly<Record<string, string>>;
}

export interface FormImportResult {
  /** Forms copied. */
  forms: number;
  /** FORM assignments made for them. */
  assignments: number;
  idMaps: {
    forms: Record<string, string>;
    /** Every source module a form assignment landed in (the modules phase reuses them). */
    modules: Record<string, string>;
  };
  /**
   * Source ids of the copied forms with a peer review whose scope could not be
   * mapped, so it now covers the whole class.
   */
  widenedScopeForms: string[];
}

/** The ids a form copy's peer review scopes map through. */
export interface FormScopeMaps {
  repositories: Readonly<Record<string, string>>;
  tags: Readonly<Record<string, string>>;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A peer review's scope, onto the target: a tag or repository through `maps`,
 * the whole class when the id does not map. Only the id the scope reads is
 * kept, so no other source id rides along.
 */
function copyScope(scope: unknown, maps: FormScopeMaps): { scope: Json; widened: boolean } {
  const source = isObject(scope) ? scope : {};
  if (source.by === 'tag' || source.by === 'repository') {
    const key = source.by === 'tag' ? 'tag_id' : 'repository_id';
    const map = source.by === 'tag' ? maps.tags : maps.repositories;
    const id = source[key];
    const mapped = typeof id === 'string' && Object.hasOwn(map, id) ? map[id] : undefined;
    if (mapped) return { scope: { by: source.by, [key]: mapped }, widened: false };
    return { scope: { by: 'classroom' }, widened: true };
  }
  return { scope: { by: 'classroom' }, widened: source.by !== 'classroom' };
}

/**
 * One field as the copy stores it: a `roster_select` without its options (the
 * names and ids of the source's people), a repeat group with its scope mapped
 * and its children copied the same way. Everything else as it is.
 */
function copyField(field: unknown, maps: FormScopeMaps, widened: { count: number }): unknown {
  if (!isObject(field)) return field;
  if (field.type === 'roster_select') return { ...field, options: [] };
  if (field.type !== 'repeat_group') return field;
  const copied: Json = { ...field };
  if (Array.isArray(field.fields)) {
    copied.fields = field.fields.map(child => copyField(child, maps, widened));
  }
  if (isObject(field.repeat)) {
    const { scope, widened: wasWidened } = copyScope(field.repeat.scope, maps);
    if (wasWidened) widened.count += 1;
    copied.repeat = { ...field.repeat, scope };
  }
  return copied;
}

/**
 * A source form's working field list as its copy stores it (see `copyField`),
 * in the shape it was stored in (the envelope or a bare list). Null for a form
 * with none, or a value of no shape a field list has.
 */
export function importableFormDefinition(
  draft: unknown,
  maps: FormScopeMaps
): { definition: unknown; widenedScopes: number } {
  const widened = { count: 0 };
  if (Array.isArray(draft)) {
    return {
      definition: draft.map(field => copyField(field, maps, widened)),
      widenedScopes: widened.count,
    };
  }
  if (isObject(draft) && Array.isArray(draft.fields)) {
    return {
      definition: { ...draft, fields: draft.fields.map(field => copyField(field, maps, widened)) },
      widenedScopes: widened.count,
    };
  }
  return { definition: null, widenedScopes: 0 };
}

/** The team tag ids a field list's peer reviews are scoped to. */
export function scopedTagIds(draft: unknown): string[] {
  const fields = Array.isArray(draft)
    ? draft
    : isObject(draft) && Array.isArray(draft.fields)
      ? draft.fields
      : [];
  const ids: string[] = [];
  for (const field of fields) {
    if (!isObject(field) || field.type !== 'repeat_group' || !isObject(field.repeat)) continue;
    const scope = field.repeat.scope;
    if (isObject(scope) && scope.by === 'tag' && typeof scope.tag_id === 'string') {
      ids.push(scope.tag_id);
    }
  }
  return ids;
}

const SOURCE_FORM_SELECT = {
  id: true,
  title: true,
  slug: true,
  description: true,
  access: true,
  draft_fields: true,
  response_cap: true,
  closes_at: true,
  responses_per_person: true,
  save_partials: true,
  confirmation_email: true,
  created_at: true,
  assignment: {
    select: {
      title: true,
      slug: true,
      position: true,
      weight: true,
      is_extra_credit: true,
      tokens_per_hour: true,
      description: true,
      student_deadline: true,
      grader_deadline: true,
      release_at: true,
      closes_at: true,
      module: {
        select: {
          id: true,
          classroom_id: true,
          title: true,
          slug: true,
          description: true,
          position: true,
        },
      },
    },
  },
} satisfies Prisma.FormSelect;

/** Upper bound on the copy's transaction: a large course's forms, one statement each. */
const FORM_COPY_TX_TIMEOUT_MS = 60_000;

/**
 * Copy every form of `sourceClassroomId` into `targetClassroomId` (see the
 * module comment for what comes along), all or nothing, in one transaction.
 *
 * Both ids are the caller's, decided on the server: the source classroom the
 * import's access check passed, and the classroom the request just created.
 * Every read is scoped to the source and every write to the target; a tag a
 * definition names is mapped only when it is the source classroom's own.
 *
 * The target is a classroom created moments ago, so each form keeps its slug
 * (two source forms never share one); a clash fails the whole copy.
 */
export async function copyFormsForImport({
  sourceClassroomId,
  targetClassroomId,
  importedBy,
  idMaps,
  stripDeadlines = true,
}: {
  sourceClassroomId: string;
  targetClassroomId: string;
  importedBy: string;
  idMaps: FormImportIdMaps;
  stripDeadlines?: boolean;
}): Promise<FormImportResult> {
  return getPrisma().$transaction(
    async tx => {
      const result: FormImportResult = {
        forms: 0,
        assignments: 0,
        idMaps: { forms: {}, modules: {} },
        widenedScopeForms: [],
      };

      const sourceForms = await tx.form.findMany({
        where: { classroom_id: sourceClassroomId },
        orderBy: { created_at: 'asc' },
        select: SOURCE_FORM_SELECT,
      });
      if (sourceForms.length === 0) return result;

      // Team tags the peer reviews are scoped to: the source's own only,
      // found or made in the target by name.
      const tags: Record<string, string> = {};
      const tagIds = [...new Set(sourceForms.flatMap(form => scopedTagIds(form.draft_fields)))];
      if (tagIds.length > 0) {
        const sourceTags = await tx.tag.findMany({
          where: { id: { in: tagIds }, classroom_id: sourceClassroomId },
          select: { id: true, name: true },
        });
        for (const tag of sourceTags) {
          const target = await tx.tag.upsert({
            where: { classroom_id_name: { classroom_id: targetClassroomId, name: tag.name } },
            create: { classroom_id: targetClassroomId, name: tag.name },
            update: {},
            select: { id: true },
          });
          tags[tag.id] = target.id;
        }
      }
      const maps: FormScopeMaps = { repositories: idMaps.repositories, tags };

      for (const form of sourceForms) {
        const { definition, widenedScopes } = importableFormDefinition(form.draft_fields, maps);
        const copy = await tx.form.create({
          data: {
            classroom_id: targetClassroomId,
            title: form.title,
            slug: form.slug,
            description: form.description,
            access: form.access,
            status: 'DRAFT',
            ...(definition !== null ? { draft_fields: definition as Prisma.InputJsonValue } : {}),
            response_cap: form.response_cap,
            closes_at: stripDeadlines ? null : form.closes_at,
            responses_per_person: form.responses_per_person,
            save_partials: form.save_partials,
            confirmation_email: form.confirmation_email,
            created_by: importedBy,
          },
          select: { id: true },
        });
        result.idMaps.forms[form.id] = copy.id;
        result.forms += 1;
        if (widenedScopes > 0) result.widenedScopeForms.push(form.id);
      }

      // The assignments, in their source order: each is appended to its module.
      // Only one whose module is the source classroom's own.
      const assignments = sourceForms
        .flatMap(form =>
          form.assignment?.module.classroom_id === sourceClassroomId
            ? [{ formId: form.id, source: form.assignment }]
            : []
        )
        .sort((a, b) => a.source.position - b.source.position);
      for (const { formId, source } of assignments) {
        const moduleId = await targetModuleFor(source.module, targetClassroomId, idMaps, tx);
        result.idMaps.modules[source.module.id] = moduleId;
        const last = await tx.assignment.findFirst({
          where: { module_id: moduleId },
          orderBy: { position: 'desc' },
          select: { position: true },
        });
        await tx.assignment.create({
          data: {
            module_id: moduleId,
            type: 'FORM',
            form_id: result.idMaps.forms[formId],
            title: source.title,
            // The source's; one that has none gets the title's, as creating
            // an assignment does.
            slug: source.slug ?? titleToIdentifier(source.title),
            position: last ? last.position + 1 : 0,
            weight: source.weight,
            is_extra_credit: source.is_extra_credit,
            tokens_per_hour: source.tokens_per_hour,
            description: source.description,
            is_published: false,
            student_deadline: stripDeadlines ? null : source.student_deadline,
            grader_deadline: stripDeadlines ? null : source.grader_deadline,
            release_at: stripDeadlines ? null : source.release_at,
            closes_at: stripDeadlines ? null : source.closes_at,
            grades_released: false,
          },
        });
        result.assignments += 1;
      }

      return result;
    },
    { timeout: FORM_COPY_TX_TIMEOUT_MS }
  );
}

/**
 * The target module for a source module: the one the repository copy already
 * made for it, else the target's module of that title, made when missing
 * (`ensureTargetModule`, unpublished), as every import of an assignment does.
 */
async function targetModuleFor(
  sourceModule: {
    id: string;
    title: string;
    slug: string | null;
    description: string | null;
    position: number;
  },
  targetClassroomId: string,
  idMaps: FormImportIdMaps,
  tx: Prisma.TransactionClient
): Promise<string> {
  const mapped = idMaps.modules[sourceModule.id];
  if (mapped) {
    const existing = await tx.module.findFirst({
      where: { id: mapped, classroom_id: targetClassroomId },
      select: { id: true },
    });
    if (existing) return existing.id;
  }
  return (await ensureTargetModule(sourceModule, targetClassroomId, tx)).id;
}
