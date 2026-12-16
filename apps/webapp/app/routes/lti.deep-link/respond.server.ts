/**
 * The deep linking response's shared steps, for the tab's response route and
 * the frame's finish route: reading the picks from the picker's form, and
 * turning resolved picks into the signed response.
 */

import * as ltiDeepLink from '@classmoji/services/lti-deep-link';
import { ltiToolUrls } from '@classmoji/services/lti';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The picked page and quiz ids of the picker's form (`page`, `quiz`, or one `pick`). */
export function readPicks(form: FormData): { pageIds: string[]; quizIds: string[] } {
  const ids = (name: string) =>
    form
      .getAll(name)
      .slice(0, ltiDeepLink.DEEP_LINK_MAX_ITEMS + 1)
      .filter((value): value is string => typeof value === 'string' && ID_RE.test(value));
  const pageIds = ids('page');
  const quizIds = ids('quiz');
  const one = form.get('pick');
  if (typeof one === 'string') {
    const [kind, id] = one.split(':');
    if (id && ID_RE.test(id)) {
      if (kind === 'page') pageIds.push(id);
      if (kind === 'quiz') quizIds.push(id);
    }
  }
  return { pageIds, quizIds };
}

/** The signed response for resolved picks, or null when it cannot be signed. */
export async function signResponse(
  state: ltiDeepLink.DeepLinkState,
  picked: { pages: ltiDeepLink.DeepLinkItem[]; quizzes: ltiDeepLink.DeepLinkItem[] }
): Promise<string | null> {
  const urls = ltiToolUrls();
  if (!urls) return null;
  return ltiDeepLink.signDeepLinkResponse({
    claims: state.claims,
    items: ltiDeepLink.contentItems(picked, urls.targetLinkUrl),
  });
}

/** The response's audit data: ids and counts only. */
export const responseAuditData = (picked: {
  pages: ltiDeepLink.DeepLinkItem[];
  quizzes: ltiDeepLink.DeepLinkItem[];
}) => ({
  items: picked.pages.length + picked.quizzes.length,
  page_ids: picked.pages.map(p => p.id),
  quiz_ids: picked.quizzes.map(q => q.id),
});
