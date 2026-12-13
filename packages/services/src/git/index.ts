import { GitProvider } from './GitProvider.ts';
import { GitHubProvider } from './GitHubProvider.ts';
import { GitLabProvider } from './GitLabProvider.ts';
import { parseGitlabId } from '@classmoji/utils';
import { getConnectionToken } from '../classmoji/gitlabConnection.service.ts';

/**
 * Factory function - returns the appropriate provider adapter for the git organization.
 *
 * @param {Object} gitOrganization - The GitOrganization record from database
 * @param {string} gitOrganization.provider - Git provider type (GITHUB, GITLAB, etc.)
 * @param {string} gitOrganization.github_installation_id - GitHub App installation ID
 * @param {string} [gitOrganization.access_token] - Access token (for GitLab/Gitea/Bitbucket)
 * @param {string} [gitOrganization.base_url] - Base URL for self-hosted providers
 * @param {string} [gitOrganization.login] - Organization login (optional)
 * @returns {GitProvider} - A concrete provider instance
 */
export function getGitProvider(gitOrganization: {
  provider: string;
  github_installation_id?: string | null;
  access_token?: string | null;
  base_url?: string | null;
  login?: string | null;
  provider_id?: string | null;
  gitlab_connection_id?: string | null;
  gitlab_instance_id?: string | null;
}) {
  const { provider, github_installation_id, access_token, base_url, login } = gitOrganization;

  switch (provider) {
    case 'GITHUB':
      if (!github_installation_id) {
        throw new Error('GitHub provider requires github_installation_id');
      }
      return new GitHubProvider(github_installation_id, login);

    case 'GITLAB': {
      // The connection is GitLab's counterpart of the installation: its token is
      // fetched (and refreshed) per call, the way installation tokens are minted.
      // A static access_token remains for a group set up with a pasted token.
      const { gitlab_connection_id } = gitOrganization;
      const token = gitlab_connection_id
        ? () => getConnectionToken(gitlab_connection_id)
        : access_token;
      if (!token) {
        throw new Error('Gitlab provider requires a Gitlab connection or access_token');
      }
      // provider_id is instance-scoped for a self-managed GitLab; the API wants
      // GitLab's own id. base_url is that instance's host (null: the default).
      return new GitLabProvider(
        parseGitlabId(gitOrganization.provider_id ?? '').rawId,
        login,
        token,
        base_url
      );
    }

    // Future implementations:

    // case 'GITEA':
    //   if (!access_token) {
    //     throw new Error('Gitea provider requires access_token');
    //   }
    //   return new GiteaProvider(access_token, base_url);

    // case 'BITBUCKET':
    //   if (!access_token) {
    //     throw new Error('Bitbucket provider requires access_token');
    //   }
    //   return new BitbucketProvider(access_token);

    default:
      throw new Error(`Provider ${provider} not yet implemented`);
  }
}

/**
 * Get a GitHub provider instance by installation ID
 * Convenience function when you have the installation ID but not the full gitOrganization object
 *
 * @param {string} installationId - GitHub App installation ID
 * @param {string} [orgLogin] - Organization login (optional)
 * @returns {GitHubProvider}
 */
export function getGitHubProvider(installationId: string, orgLogin: string | null = null) {
  return new GitHubProvider(installationId, orgLogin);
}

/**
 * Get team name for a classroom based on role
 * Format: {classroom-slug}-{students|assistants}
 * Example: cs101-25w-students (CS101 Winter 2025 students)
 *
 * BY DESIGN this mapping is binary: STUDENT gets the students team and EVERY
 * non-student role (ASSISTANT, TEACHER, OWNER) shares the ONE staff team,
 * `{slug}-assistants`. One team is what the teaching staff need — they all get
 * the same repository access — and the `-assistants` name is load-bearing:
 * existing organizations already have teams under it, so splitting or renaming
 * would be a migration of live GitHub state, not a code change.
 *
 * @param {Object} classroom - Classroom object with slug
 * @param {string} classroom.slug - Unique classroom slug
 * @param {'STUDENT' | 'ASSISTANT' | 'TEACHER' | 'OWNER'} role - User role
 * @returns {string} Team name (e.g., "cs101-25w-students")
 */
export function getTeamNameForClassroom(classroom: { slug: string }, role: string) {
  if (!classroom?.slug) {
    throw new Error('getTeamNameForClassroom requires classroom.slug');
  }
  const suffix = role === 'STUDENT' ? 'students' : 'assistants';
  const teamName = `${classroom.slug}-${suffix}`;
  // GitHub team names have a 100-character limit
  if (teamName.length > 100) {
    throw new Error(`Team name exceeds GitHub's 100-character limit: ${teamName}`);
  }
  return teamName;
}

/**
 * Ensure a classroom team exists on GitHub, creating it if necessary.
 * This is idempotent - safe to call multiple times.
 * Uses getTeamNameForClassroom internally for naming - single source of truth.
 *
 * @param {Object} gitProvider - GitProvider instance
 * @param {string} orgLogin - GitHub organization login
 * @param {Object} classroom - Classroom object with slug
 * @param {'STUDENT' | 'ASSISTANT' | 'TEACHER' | 'OWNER'} role - Role to create
 *   team for; every non-student role resolves to the same staff team
 * @returns {Promise<{id: number, slug: string, name: string}>} Team object
 */
export async function ensureClassroomTeam(
  gitProvider: GitProvider,
  orgLogin: string,
  classroom: { slug: string },
  role: string
) {
  const teamName = getTeamNameForClassroom(classroom, role);

  try {
    return await gitProvider.getTeam(orgLogin, teamName);
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
  }
  try {
    return await gitProvider.createTeam(orgLogin, teamName);
  } catch (error) {
    // Another call made it between the lookup and the create (Github answers
    // 422, a taken Gitlab path is adopted by the provider itself): the team on
    // this name is the classroom's own, since classroom slugs are unique in
    // their organization and no other team may end in `-students` or
    // `-assistants` (isReservedSlug). Only this caller takes an existing team.
    // The name is its own slug (a classroom slug is lowercase, no spaces), as
    // in the lookup above.
    if ((error as { status?: number }).status === 422) {
      return await gitProvider.getTeam(orgLogin, teamName);
    }
    throw error;
  }
}

// Re-export Octokit for direct use when needed
export { Octokit } from 'octokit';

// Installation-token failure formatters (pure; safe to import anywhere).
export {
  describeTokenMintError,
  extractStatus as tokenMintErrorStatus,
  redactAccessTokens,
} from './tokenErrors.ts';

export { GitProvider, GitHubProvider, GitLabProvider };
