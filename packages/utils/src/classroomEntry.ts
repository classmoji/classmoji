/**
 * The classroom entry rule: whether a classroom takes a person in, by its
 * status and their role there. An UNPUBLISHED classroom admits its owners
 * only; every other status admits every role (a LOCKED one is read-only for
 * non-owners, which the mutation rule decides; archiving closes it to no
 * member).
 *
 * The one copy. Read by the web, pages and slides gates
 * (`@classmoji/auth/server`), the MCP's (`authz/pure.ts` and the registry),
 * the pages app's section rule (`pageSections.server.ts`), page comments
 * (`pageComments.service.ts`) and an LMS launch (`ltiLaunch.service.ts`).
 * `role` null (no role, or a launch that names none) is no owner.
 */
export function canEnterClassroom({
  status,
  role,
}: {
  status: string;
  role: string | null;
}): boolean {
  return !(status === 'UNPUBLISHED' && role !== 'OWNER');
}
