import { insideLmsPage } from '@classmoji/utils/lti-keep-in-frame';

/**
 * Whether this window is inside the LMS page in a launch session whose links
 * stay in the LMS's frame (the root's `keepInFrame`: a Canvas launch session),
 * where a new tab of ours would be signed out and the root keeps such a link
 * in this window (`keepOwnLinksInFrame`, by the same `insideLmsPage`). The
 * same session in its own tab gets false. Browser only: false on the server.
 */
export function linksStayInFrame(keepInFrame: unknown): boolean {
  return (
    Array.isArray(keepInFrame) &&
    typeof window !== 'undefined' &&
    insideLmsPage(
      window,
      keepInFrame.filter((origin): origin is string => typeof origin === 'string')
    )
  );
}
