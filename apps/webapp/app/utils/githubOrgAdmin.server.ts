/**
 * Whether the signed-in user administers a Github organization, asked of
 * Github with the user's own token: `@classmoji/services/github-org-admin`.
 */
export {
  GITHUB_ORG_CHECK_TIMEOUT_MS,
  GithubOrgCheckTimeoutError,
  MAX_VIEWER_ORGANIZATION_PAGES,
  readOrganizationAdmin,
  readViewerOrganizations,
  type GithubOrganizationAdmin,
  type GithubViewerOrganization,
  type GraphqlClient,
} from '@classmoji/services/github-org-admin';
