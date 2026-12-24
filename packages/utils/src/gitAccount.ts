/**
 * Whether one assignment needs a Github or Gitlab account its viewer does not
 * have: a repository assignment, for an account an LMS launch made (`launchOnly`,
 * the services' `isLaunchOnlyUser`). Such a row shows its title, its dates and
 * that it needs one, with no link: no repository, issue, team, extension, page
 * or deck. The one rule for every student screen and MCP read.
 */
export function assignmentNeedsGitAccount(
  type: string | null | undefined,
  launchOnly: boolean
): boolean {
  return launchOnly && type === 'REPO';
}
