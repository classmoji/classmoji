/**
 * The Lexicon page's loader: who may open it and what it ships.
 *
 * Every member of the classroom, pending invites included, reads every term
 * (`ClassmojiService.lexicon.lexiconViewer`, the one rule; the embedding
 * host's `roleCeiling` clamps it, as the page reader's). An LMS learner's
 * confined launch session reads it in its own classroom as a student. A
 * signed-in stranger, a confined session of another classroom included, is
 * refused (403) with the day's non-member row, the standard one every gate
 * writes (for that confined session the pages root answers the document
 * with the sign-in redirect, on every address this route matches). There is
 * no Lexicon page for anonymous readers or on class sites.
 *
 * What ships, per viewer:
 *   - every term as `listTerms` builds it for this viewer: "Appears on"
 *     names only pages they may open, a module only when they may see it,
 *     and their own "Know it" state when they are an accepted member;
 *   - `staff` (the accepted teaching team): the "Not on any page yet"
 *     marker and filter, and the term controls;
 *   - `canDefine`: the term controls work (`canDefineTerms`, the rule
 *     `POST /api/lexicon` applies: the classroom writable for their accepted
 *     role, never under View as), with the class's modules for the form;
 *   - `canKnow`: the "Know it" ticks work (`canKnowTerms`, the rule
 *     `POST /api/lexicon-know` applies: an accepted member, the classroom
 *     open to them (the entry rule), never under View as).
 *
 * View as: the viewed user's ticks are drawn with every control inert, and a
 * (non-HEAD) load that ships them writes one VIEW row (`tool: 'lexicon_page'`,
 * `via: 'web'`), as the page reader's `page_reader` row; a failed write does
 * not fail the page. A user loading their own lexicon writes nothing.
 *
 * Pure on purpose (the I/O comes in as `LexiconPageDeps`), so the unit suite
 * drives every role and status with fakes.
 */
import type { RefusedCaller, RefusalRow } from '@classmoji/auth/refusal-audit';
import { isSlugOrId } from '@classmoji/utils';

import type { LexiconApiViewer } from '~/utils/lexiconApi.server.ts';
import { canDefineTerms, canKnowTerms } from '~/utils/lexiconApi.server.ts';
import { parseRoleCeiling, type RoleCeiling } from '~/utils/roleCeiling.ts';
import type {
  LexiconPageAccess,
  LexiconPageData,
  LexiconPageModule,
  LexiconPageTerm,
} from '~/components/lexicon/page/types.ts';

export type { LexiconPageAccess, LexiconPageData, LexiconPageModule, LexiconPageTerm };

export interface LexiconPageSession {
  userId: string;
  impersonated: boolean;
  impersonatedBy: string | null;
  /**
   * An LMS learner's confined launch session: its classroom, else null. The
   * lexicon rule reads it as a STUDENT there and as no member anywhere else.
   */
  confined: { classroomId: string } | null;
}

export interface LexiconPageClassroom {
  id: string;
  slug: string;
  name: string;
  status: string;
}

export interface LexiconPageViewRow {
  user_id: string;
  classroom_id: string;
  role: string;
  resource_type: 'LEXICON';
  resource_id: string;
  action: 'VIEW';
  data: { tool: 'lexicon_page'; via: 'web'; term_count: number };
}

export interface LexiconPageDeps {
  /** The signed-in user, or null (no session, or one that could not be read). */
  getSession(request: Request): Promise<LexiconPageSession | null>;
  findClassroom(slug: string): Promise<LexiconPageClassroom | null>;
  /** `ClassmojiService.lexicon.lexiconViewer`. */
  lexiconViewer(args: {
    userId: string;
    classroomId: string;
    roleCeiling: RoleCeiling | null;
    confined: { classroomId: string } | null;
  }): Promise<LexiconApiViewer>;
  /** `ClassmojiService.lexicon.listTerms`: every term, as this viewer sees it. */
  listTerms(args: {
    classroomId: string;
    viewer: LexiconApiViewer;
    userId: string;
  }): Promise<LexiconPageTerm[]>;
  /** The classroom's modules in their order, drafts included (`lexicon.moduleChoices`). */
  listModules(classroomId: string): Promise<LexiconPageModule[]>;
  recordMemberOrNonMemberRefusal(
    request: Request,
    caller: RefusedCaller,
    row: RefusalRow
  ): Promise<void>;
  /** The pages audit funnel (`recordAudit`): never throws. */
  recordView(row: LexiconPageViewRow, impersonatedBy: string | null): Promise<void>;
}

export async function loadLexiconPage(
  { request, url, classroomSlug }: { request: Request; url: URL; classroomSlug: string },
  deps: LexiconPageDeps
): Promise<LexiconPageData> {
  const classroom = isSlugOrId(classroomSlug) ? await deps.findClassroom(classroomSlug) : null;
  if (!classroom) throw new Response('Classroom not found', { status: 404 });

  const session = await deps.getSession(request);
  if (!session) throw new Response('Sign in to continue', { status: 401 });

  const viewer = await deps.lexiconViewer({
    userId: session.userId,
    classroomId: classroom.id,
    roleCeiling: parseRoleCeiling(url.searchParams.get('roleCeiling')),
    confined: session.confined,
  });
  if (!viewer.canRead) {
    // No role here: the day's one non-member row, the standard shape (the
    // row given only names this surface in the log of a failed write).
    await deps.recordMemberOrNonMemberRefusal(
      request,
      { userId: session.userId, classroom: { id: classroom.id }, role: null },
      { tool: 'pages.lexicon', reason: 'role' }
    );
    throw new Response('You are not a member of this class', { status: 403 });
  }

  const canDefine = canDefineTerms({
    viewer: { teachingTeam: viewer.canWrite, acceptedRole: viewer.acceptedRole },
    classroomStatus: classroom.status,
    impersonated: session.impersonated,
  });
  const [terms, classModules] = await Promise.all([
    deps.listTerms({ classroomId: classroom.id, viewer, userId: session.userId }),
    deps.listModules(classroom.id),
  ]);

  // The filter offers the modules the terms name (already only those this
  // viewer may see), in the class's order.
  const named = new Map(
    terms.flatMap(term => (term.module ? [[term.module.id, term.module]] : []))
  );
  const modules = classModules.flatMap(module => named.get(module.id) ?? []);
  for (const module of named.values()) if (!modules.includes(module)) modules.push(module);

  const showKnown = viewer.canKnow;
  const access: LexiconPageAccess = {
    staff: viewer.canWrite,
    canDefine,
    showKnown,
    canKnow: canKnowTerms({
      viewer,
      classroomStatus: classroom.status,
      impersonated: session.impersonated,
    }),
    viewingAs: session.impersonated,
  };

  // View as: the viewed user's ticks are on this load. One row, after the
  // read, never on a HEAD; the funnel reports a failed write and the page
  // still loads.
  if (session.impersonated && showKnown && request.method !== 'HEAD') {
    await deps.recordView(
      {
        user_id: session.userId,
        classroom_id: classroom.id,
        role: viewer.acceptedRole as string,
        resource_type: 'LEXICON',
        resource_id: classroom.id,
        action: 'VIEW',
        data: { tool: 'lexicon_page', via: 'web', term_count: terms.length },
      },
      session.impersonatedBy
    );
  }

  return {
    classroom: { id: classroom.id, slug: classroom.slug, name: classroom.name },
    terms,
    modules,
    formModules: canDefine ? classModules : [],
    access,
  };
}
