/**
 * The deep linking response's shared steps, for the tab's response route and
 * the frame's finish route: reading the picks from the picker's form, and
 * answering the LMS with the signed response for resolved picks (one audit
 * row for the person who picked).
 */

import { deepLinkResponsePage, noticePage } from '@classmoji/auth/lti';
import * as ltiDeepLink from '@classmoji/services/lti-deep-link';
import { ltiToolUrls } from '@classmoji/services/lti';
import { addClassroomAuditLog } from '~/utils/helpers';

/** The audit tool of every deep linking row (the response, and refusals). */
export const DEEP_LINK_TOOL = 'web:lti.deep_link';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The picker's form names, by kind. */
const PICK_NAMES = {
  page: 'pageIds',
  deck: 'deckIds',
  quiz: 'quizIds',
  handin: 'handInIds',
} as const;

/** The picked ids of the picker's form (`page`, `deck`, `quiz`, `handin`, or one `pick` of `kind:id`). */
export function readPicks(form: FormData): ltiDeepLink.DeepLinkPickIds {
  const ids = (name: string) =>
    form
      .getAll(name)
      .slice(0, ltiDeepLink.DEEP_LINK_MAX_ITEMS + 1)
      .filter((value): value is string => typeof value === 'string' && ID_RE.test(value));
  const picks = {
    pageIds: ids('page'),
    deckIds: ids('deck'),
    quizIds: ids('quiz'),
    handInIds: ids('handin'),
  };
  const one = form.get('pick');
  if (typeof one === 'string') {
    const [kind, id] = one.split(':');
    const into = PICK_NAMES[kind as keyof typeof PICK_NAMES];
    if (into && id && ID_RE.test(id)) picks[into].push(id);
  }
  return picks;
}

/** The ids of resolved picks, as the frame's stored picks keep them. */
export const pickIds = (
  picked: ltiDeepLink.DeepLinkItems
): { pageIds: string[]; deckIds: string[]; quizIds: string[]; handInIds: string[] } => ({
  pageIds: picked.pages.map(item => item.id),
  deckIds: picked.decks.map(item => item.id),
  quizIds: picked.quizzes.map(item => item.id),
  handInIds: picked.handIns.map(item => item.id),
});

/**
 * The LMS's answer for resolved picks: the signed response posted to the
 * request's own return URL (framed by `frameSources`), after one audit row (a
 * change: `LTI_CONNECTION` on the course link, ids and counts). When no
 * response can be signed (no tool key, or the platform switched off or
 * changed since the request), the notice that its answer couldn't be signed
 * and the items are to be added again from the LMS; the finish route's target
 * check refuses a changed platform before this, with its own notice.
 */
export async function respond(
  request: Request,
  {
    state,
    picked,
    gate,
    frameSources,
  }: {
    state: ltiDeepLink.DeepLinkState;
    picked: ltiDeepLink.DeepLinkItems;
    gate: { userId: string; role: 'OWNER' | 'TEACHER' };
    frameSources: readonly string[];
  }
): Promise<Response> {
  const urls = ltiToolUrls();
  const jwt = urls
    ? await ltiDeepLink.signDeepLinkResponse({
        claims: state.claims,
        items: ltiDeepLink.contentItems(picked, urls.targetLinkUrl),
      })
    : null;
  if (!jwt) {
    return noticePage({
      text: "Classmoji couldn't sign its answer to your LMS. Add the items again from your LMS.",
      frameSources,
    });
  }
  const ids = pickIds(picked);
  await addClassroomAuditLog({
    request,
    classroomId: state.classroomId,
    userId: gate.userId,
    role: gate.role,
    action: 'CREATE',
    resourceType: 'LTI_CONNECTION',
    resourceId: state.linkId,
    metadata: {
      tool: DEEP_LINK_TOOL,
      items: ids.pageIds.length + ids.deckIds.length + ids.quizIds.length + ids.handInIds.length,
      page_ids: ids.pageIds,
      deck_ids: ids.deckIds,
      quiz_ids: ids.quizIds,
      assignment_ids: ids.handInIds,
    },
  });
  return deepLinkResponsePage({
    jwt,
    returnUrl: state.claims.returnUrl,
    frameSources,
  });
}
