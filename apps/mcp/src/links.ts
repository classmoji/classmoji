/**
 * Web addresses for what the tools return (#1232): the `url` an AI client
 * hands its user to open a classroom, deck, page, module, quiz, form,
 * repository or assignment in the app.
 *
 * Each link is built for the role the registry resolved for this call
 * (`ctx.classroom.role`, after the role ceiling), because the webapp keeps one
 * route tree per role and each tree is gated to it: an owner's link goes under
 * `/admin`, a teacher's under `/teacher`, and so on (`webappRolePrefix`). Where
 * a role's tree has no page for one item (a teacher has no repository page, a
 * student no module page), the link is that role's list page instead.
 *
 * A link target only: it decides which address to point at, never who may
 * open it. Every one of these routes runs its own check, and a tool hands out
 * the link only beside a row it already decided the caller may read.
 *
 * Hosts are read at call time from the same variables the apps use:
 * WEBAPP_URL (config.ts), SLIDES_URL and PAGES_URL. Outside production the
 * slides and pages hosts default to the local dev ports; in production an
 * unset one gives no link (null) rather than a localhost one.
 */

import type { Role } from '@classmoji/database/client';
import { webappClassUrl, webappRolePrefix } from '@classmoji/utils/webapp-links';
import { WEBAPP_URL } from './config.ts';
import type { ToolContext } from './mcp/registry.ts';

const trim = (url: string) => url.replace(/\/+$/, '');

function appOrigin(name: 'SLIDES_URL' | 'PAGES_URL', devDefault: string): string | null {
  const value = process.env[name]?.trim();
  if (value) return trim(value);
  return process.env.NODE_ENV === 'production' ? null : devDefault;
}

/** The slides app's origin, or null in production without SLIDES_URL. */
export function slidesOrigin(): string | null {
  return appOrigin('SLIDES_URL', 'http://localhost:6500');
}

/** The pages app's origin, or null in production without PAGES_URL. */
export function pagesOrigin(): string | null {
  return appOrigin('PAGES_URL', 'http://localhost:7100');
}

const seg = (value: string) => encodeURIComponent(value);

/**
 * The classroom's home in the caller's tree: the dashboard for staff, and for
 * a student the classroom index, which opens the landing page the class chose
 * (`default_student_page`). `/admin/{slug}` has no index of its own.
 */
export function classroomUrl(
  role: Role | string | null | undefined,
  classroomSlug: string
): string {
  const prefix = webappRolePrefix(role);
  return prefix === 'student'
    ? `${WEBAPP_URL}/student/${seg(classroomSlug)}`
    : webappClassUrl(WEBAPP_URL, role, seg(classroomSlug), 'dashboard');
}

/** A section of the classroom in the caller's tree (`pages`, `modules`, ...). */
function sectionUrl(role: Role | string | null | undefined, classroomSlug: string, path: string) {
  return webappClassUrl(WEBAPP_URL, role, seg(classroomSlug), path);
}

/** A page in the app's reader or editor (every role's tree has `pages/:pageId`). */
export function pageUrl(role: Role | string, classroomSlug: string, pageId: string): string {
  return sectionUrl(role, classroomSlug, `pages/${seg(pageId)}`);
}

/** A quiz (every role's tree has `quizzes/:quizId`). */
export function quizUrl(role: Role | string, classroomSlug: string, quizId: string): string {
  return sectionUrl(role, classroomSlug, `quizzes/${seg(quizId)}`);
}

/** An assignment (every role's tree has `assignments/:id`). */
export function assignmentUrl(
  role: Role | string,
  classroomSlug: string,
  assignmentId: string
): string {
  return sectionUrl(role, classroomSlug, `assignments/${seg(assignmentId)}`);
}

/** A module: its own page for an owner (`/admin` only), else the modules list. */
export function moduleUrl(
  role: Role | string,
  classroomSlug: string,
  moduleSlug: string | null | undefined
): string {
  return webappRolePrefix(role) === 'admin' && moduleSlug
    ? sectionUrl(role, classroomSlug, `modules/${seg(moduleSlug)}`)
    : sectionUrl(role, classroomSlug, 'modules');
}

/**
 * A repository (an assignment's template and settings): its own page for an
 * owner or assistant (`repos/:title`), else the repositories list (a teacher's
 * and a student's tree have none).
 */
export function repositoryUrl(role: Role | string, classroomSlug: string, title: string): string {
  const prefix = webappRolePrefix(role);
  return prefix === 'admin' || prefix === 'assistant'
    ? sectionUrl(role, classroomSlug, `repos/${seg(title)}`)
    : sectionUrl(role, classroomSlug, 'repos');
}

/** A form's fill page in the pages app (the address the class site's short link opens). */
export function formUrl(classroomSlug: string, formSlug: string): string | null {
  const origin = pagesOrigin();
  return origin ? `${origin}/${seg(classroomSlug)}/forms/${seg(formSlug)}` : null;
}

/** A form's builder and responses in the pages app (staff), or nulls without PAGES_URL. */
export function formStaffUrls(
  classroomSlug: string,
  formSlug: string
): { edit_url: string | null; responses_url: string | null } {
  const base = formUrl(classroomSlug, formSlug);
  if (!base) return { edit_url: null, responses_url: null };
  return { edit_url: `${base}/edit`, responses_url: `${base}/responses` };
}

/** A deck's own view in the slides app (`url` of `deckUrls`). */
export function deckViewUrl(slideId: string): string | null {
  const origin = slidesOrigin();
  return origin ? `${origin}/${seg(slideId)}` : null;
}

/**
 * The `url` of each kind of item in one classroom, for one role: what the
 * module list and assignment materials link their items with.
 */
export function classroomLinks(role: Role | string, classroomSlug: string) {
  return {
    page: (id: string) => pageUrl(role, classroomSlug, id),
    deck: (id: string) => deckViewUrl(id),
    quiz: (id: string) => quizUrl(role, classroomSlug, id),
    repository: (title: string) => repositoryUrl(role, classroomSlug, title),
    form: (slug: string) => formUrl(classroomSlug, slug),
    module: (slug: string | null | undefined) => moduleUrl(role, classroomSlug, slug),
    assignment: (id: string) => assignmentUrl(role, classroomSlug, id),
  };
}

export type ClassroomLinks = ReturnType<typeof classroomLinks>;

/** `classroomLinks` for this call's classroom and the role the registry resolved. */
export function linksFor(ctx: ToolContext): ClassroomLinks {
  if (!ctx.classroom) throw new Error('Classroom context missing (tool misregistered?)');
  const { role, classroom } = ctx.classroom;
  return classroomLinks(role, (classroom as unknown as { slug: string }).slug);
}

/** What a caller may do with a deck, for which of its addresses to hand out. */
export interface DeckLinkRights {
  /** The slides gate's edit rule (assertSlideEditable / assertSlideAccess). */
  canEdit: boolean;
  /** The teaching team: presenter and speaker-notes views. */
  isStaff: boolean;
}

export interface DeckUrls {
  url: string | null;
  editor_url?: string | null;
  present_url?: string | null;
  speaker_notes_url?: string | null;
}

/**
 * A deck's addresses in the slides app: `url` (the deck as this caller sees
 * it) for everyone; the editor (`?mode=edit`) for whoever may edit it; the
 * presenter and speaker-notes views for the teaching team. A file or link
 * "deck" downloads or redirects at `url`, and has no other view.
 *
 * Presenting a draft is the editors' only (assertSlideAccess), so a staff
 * member who cannot edit a draft gets no presenter link for it.
 */
export function deckUrls(
  slide: { id: string; kind?: string | null; is_draft?: boolean | null },
  rights: DeckLinkRights
): DeckUrls {
  const url = deckViewUrl(slide.id);
  if (!rights.isStaff || (slide.kind && slide.kind !== 'DECK')) return { url };
  const canPresent = slide.is_draft ? rights.canEdit : true;
  return {
    url,
    ...(rights.canEdit ? { editor_url: url ? `${url}?mode=edit` : null } : {}),
    ...(canPresent ? { present_url: url ? `${url}/present` : null } : {}),
    speaker_notes_url: url ? `${url}/speaker` : null,
  };
}

/** The slides edit rule for one deck: OWNER/TEACHER any, ASSISTANT own or team-edit. */
export function canEditDeck(
  roles: readonly string[],
  userId: string,
  slide: { created_by?: string | null; allow_team_edit?: boolean | null }
): boolean {
  if (roles.includes('OWNER') || roles.includes('TEACHER')) return true;
  if (!roles.includes('ASSISTANT')) return false;
  return String(slide.created_by) === String(userId) || Boolean(slide.allow_team_edit);
}

/** A deck's addresses for this caller (its roles in the classroom, its user id). */
export function deckUrlsFor(
  classroom: { role: string; roles?: readonly string[] },
  userId: string,
  slide: {
    id: string;
    kind?: string | null;
    is_draft?: boolean | null;
    created_by?: string | null;
    allow_team_edit?: boolean | null;
  }
): DeckUrls {
  const isStaff = ['OWNER', 'TEACHER', 'ASSISTANT'].includes(classroom.role);
  return deckUrls(slide, {
    isStaff,
    canEdit: isStaff && canEditDeck(classroom.roles ?? [classroom.role], userId, slide),
  });
}

/** A Reveal position, 0-based: horizontal, then vertical within a stack. */
export interface RevealPosition {
  h: number;
  v: number;
}

/** The location hash of a Reveal position (the slides app sets `hash: true`). */
export function revealHash({ h, v }: RevealPosition): string {
  return v > 0 ? `#/${h}/${v}` : `#/${h}`;
}

interface PositionedSlide {
  id: string;
  html?: string | null;
  hidden?: boolean;
  attrs?: Record<string, string> | null;
  children?: PositionedSlide[];
}

/**
 * Where each slide sits in the deck as the viewer and the editor number it
 * (null: not shown there). A stack's own entry is the stack's first slide.
 *
 * - reveal.js removes a section with `data-visibility="hidden"` in every
 *   view, the editor's included (`showHiddenSlides` is never set);
 * - the viewer also loses `data-hidden` slides, by the slides app's rule
 *   (`withoutHiddenSlides`, @classmoji/services/slides/hidden): a hidden
 *   stack goes whole, a hidden child goes alone, and a stack whose children
 *   are all hidden goes too unless it has content of its own. A stack that
 *   reaches reveal.js with no child left shows as one flat slide.
 */
export function slidePositions(
  slides: readonly PositionedSlide[]
): Map<string, { view: RevealPosition | null; editor: RevealPosition | null }> {
  const out = new Map<string, { view: RevealPosition | null; editor: RevealPosition | null }>();
  const removed = (s: PositionedSlide) => s.attrs?.['data-visibility'] === 'hidden';
  const set = (id: string, key: 'view' | 'editor', at: RevealPosition | null) => {
    const entry = out.get(id) ?? { view: null, editor: null };
    entry[key] = at;
    out.set(id, entry);
  };

  const number = (key: 'view' | 'editor', dropped: (s: PositionedSlide) => boolean) => {
    let h = 0;
    for (const top of slides) {
      const children = top.children ?? [];
      if (dropped(top)) {
        set(top.id, key, null);
        for (const child of children) set(child.id, key, null);
        continue;
      }
      if (children.length === 0) {
        set(top.id, key, { h: h++, v: 0 });
        continue;
      }
      const kept = children.filter(child => !dropped(child));
      if (kept.length === 0) {
        for (const child of children) set(child.id, key, null);
        // The server drops a stack whose children are all data-hidden and
        // that has no content of its own; any other stack reaches reveal.js,
        // which keeps the emptied section as one flat slide.
        const gone =
          key === 'view' && children.every(child => child.hidden === true) && !top.html?.trim();
        set(top.id, key, gone ? null : { h: h++, v: 0 });
        continue;
      }
      set(top.id, key, { h, v: 0 });
      let v = 0;
      for (const child of children) set(child.id, key, dropped(child) ? null : { h, v: v++ });
      h++;
    }
  };

  number('editor', removed);
  number('view', s => removed(s) || s.hidden === true);
  return out;
}
