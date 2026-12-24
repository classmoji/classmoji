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
function quizUrl(role: Role | string, classroomSlug: string, quizId: string): string {
  return sectionUrl(role, classroomSlug, `quizzes/${seg(quizId)}`);
}

/** What an assignment's link needs to know about it. */
export interface LinkedAssignment {
  id: string;
  type: string;
  /** The quiz of a QUIZ assignment, when the row carries it (staff links only). */
  quizId?: string | null;
}

/**
 * An assignment where the caller's tree opens it, or null where it has none.
 *
 * - A student: `assignments/:id` serves repository assignments only; any
 *   other opens on the Assignments list (`?assignment=`), as the app's
 *   notices link it. Never the quiz's own address: a student's row does not
 *   name its target.
 * - Staff: a quiz assignment opens its quiz (`quizzes/:quizId`); any other
 *   `assignments/:id`, which opens a repository assignment's grading page and
 *   sends a form one on to the form. An assistant has no forms screen, so a
 *   form assignment gets no link.
 * - A file upload assignment (SUBMISSION) opens `handins/:id` in every tree:
 *   the student's own submission, the teaching team's grading list.
 */
function assignmentUrl(
  role: Role | string,
  classroomSlug: string,
  assignment: LinkedAssignment
): string | null {
  const prefix = webappRolePrefix(role);
  if (assignment.type === 'SUBMISSION') {
    return sectionUrl(role, classroomSlug, `handins/${seg(assignment.id)}`);
  }
  if (prefix === 'student') {
    return assignment.type === 'REPO'
      ? sectionUrl(role, classroomSlug, `assignments/${seg(assignment.id)}`)
      : `${sectionUrl(role, classroomSlug, 'assignments')}?assignment=${seg(assignment.id)}`;
  }
  if (assignment.type === 'QUIZ' && assignment.quizId) {
    return quizUrl(role, classroomSlug, assignment.quizId);
  }
  if (prefix === 'assistant' && assignment.type === 'FORM') return null;
  return sectionUrl(role, classroomSlug, `assignments/${seg(assignment.id)}`);
}

/** A module: its own page for an owner (`/admin` only), else the modules list. */
function moduleUrl(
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
function repositoryUrl(role: Role | string, classroomSlug: string, title: string): string {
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
    assignment: (assignment: LinkedAssignment) => assignmentUrl(role, classroomSlug, assignment),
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
  /** The teaching team: the presenter view, and speaker notes on any deck. */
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
 * presenter and speaker-notes views for the teaching team, and the
 * speaker-notes view for anyone else when the deck shares its notes
 * (`show_speaker_notes`). A file or link
 * "deck" downloads or redirects at `url`, and has no other view.
 *
 * Presenting a draft is the editors' only (assertSlideAccess), so a staff
 * member who cannot edit a draft gets no presenter link for it.
 */
export function deckUrls(
  slide: {
    id: string;
    kind?: string | null;
    is_draft?: boolean | null;
    show_speaker_notes?: boolean | null;
  },
  rights: DeckLinkRights
): DeckUrls {
  const url = deckViewUrl(slide.id);
  if (slide.kind && slide.kind !== 'DECK') return { url };
  if (!rights.isStaff) {
    // A deck that shares its speaker notes opens them to everyone who may
    // view it (assertSlideAccess's canViewSpeakerNotes).
    return slide.show_speaker_notes
      ? { url, speaker_notes_url: url ? `${url}/speaker` : null }
      : { url };
  }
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
    show_speaker_notes?: boolean | null;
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
  notes?: string | null;
  hidden?: boolean;
  attrs?: Record<string, string> | null;
  children?: PositionedSlide[];
}

/**
 * Whether an editor link can carry a slide's place. The slides app maps a
 * link's hash into the editor's numbering over the deck as loaded, with its
 * `data-visibility="hidden"` sections still in it, and reveal.js removes them
 * only afterwards; so in a deck that also has `data-hidden` slides the hash
 * can land on another slide. Such a deck gets the editor link without a slide.
 */
export function editorSlideLinksHold(slides: readonly PositionedSlide[]): boolean {
  const all = slides.flatMap(slide => [slide, ...(slide.children ?? [])]);
  const hiddenByApp = all.some(slide => slide.hidden === true);
  const hiddenByReveal = all.some(slide => slide.attrs?.['data-visibility'] === 'hidden');
  return !(hiddenByApp && hiddenByReveal);
}

/**
 * Where each slide sits in the deck as the viewer numbers it (null: the viewer
 * does not show it). A stack's own entry is the stack's first slide.
 *
 * Every link's hash is read in this numbering, the editor's too: `?mode=edit`
 * mounts the view first, and the slides app carries the hash into the
 * editor's numbering when it switches (`carryHashAcrossModes`). So a slide the
 * viewer does not show cannot be linked at all.
 *
 * - the slides app drops `data-hidden` slides for the viewer
 *   (`withoutHiddenSlides`, @classmoji/services/slides/hidden): a hidden
 *   stack goes whole, a hidden child goes alone;
 * - reveal.js then removes each `data-visibility="hidden"` section
 *   (`showHiddenSlides` is never set).
 * - A stack left with no child goes in both steps unless it has content of
 *   its own (its notes count); with content it shows as one flat slide.
 */
export function slidePositions(
  slides: readonly PositionedSlide[]
): Map<string, RevealPosition | null> {
  const out = new Map<string, RevealPosition | null>();
  const dropped = (s: PositionedSlide) =>
    s.hidden === true || s.attrs?.['data-visibility'] === 'hidden';
  let h = 0;
  for (const top of slides) {
    const children = top.children ?? [];
    if (dropped(top)) {
      out.set(top.id, null);
      for (const child of children) out.set(child.id, null);
      continue;
    }
    if (children.length === 0) {
      out.set(top.id, { h: h++, v: 0 });
      continue;
    }
    if (children.every(dropped)) {
      for (const child of children) out.set(child.id, null);
      // Its notes are content too (an <aside> in the section): it stays.
      const ownContent = Boolean(top.html?.trim()) || top.notes != null;
      out.set(top.id, ownContent ? { h: h++, v: 0 } : null);
      continue;
    }
    out.set(top.id, { h, v: 0 });
    let v = 0;
    for (const child of children) out.set(child.id, dropped(child) ? null : { h, v: v++ });
    h++;
  }
  return out;
}
