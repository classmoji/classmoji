import { parseGitlabId, type RepoDeleteSkip } from '@classmoji/utils';
import type { GitProvider, RepositoryById } from './GitProvider.ts';

interface RepoDeleteOrganization {
  provider: string;
  gitlab_instance_id?: string | null;
}

/** Where a GitRepo row's repository is on the provider, and whether it may be deleted. */
export interface LocatedRepo {
  /** The id the provider gave it (raw on Gitlab, not instance-scoped). */
  id: string;
  /** What the lookup found; null when no repository has that id. */
  found: RepositoryById | null;
  /** Why it must be left; null when it may be deleted. */
  skipped: RepoDeleteSkip | null;
}

interface LocateArgs {
  gitProvider: GitProvider;
  gitOrganization: RepoDeleteOrganization;
  /** As stored on the GitRepo row (instance-scoped on a self-managed Gitlab). */
  providerId: string;
  /** Where the class's repos live: the org login, or the Gitlab projects subgroup path. */
  namespace: string;
  /** The id of that org, when known (Github: the organization's provider id). */
  namespaceId?: string | null;
}

/**
 * Find on Github or Gitlab the repository a GitRepo row names, by the
 * provider id stored on the row, never by the stored name (which a rename
 * frees for another repository). Deletes nothing.
 *
 * - On Gitlab the stored id must be one of the organization's instance, or it
 *   throws.
 * - It may be deleted only when it is still in `namespace` (compared by
 *   `namespaceId` when given, so a renamed organization still matches) and not
 *   already waiting to be deleted; otherwise `skipped` says why. No repository
 *   with that id (deleted, or out of the app's reach) is `not_found`.
 *
 * Any other failure throws.
 */
export const locateProviderRepo = async ({
  gitProvider,
  gitOrganization,
  providerId,
  namespace,
  namespaceId,
}: LocateArgs): Promise<LocatedRepo> => {
  let id = providerId;
  if (gitOrganization.provider === 'GITLAB') {
    const { instanceId, rawId } = parseGitlabId(providerId);
    if (instanceId !== (gitOrganization.gitlab_instance_id ?? null)) {
      throw new Error(`Repo id ${providerId} is not one of this organization's Gitlab instance`);
    }
    id = rawId;
  }

  const found = await gitProvider.getRepositoryById(id);
  if (!found) return { id, found, skipped: 'not_found' };
  const here =
    namespaceId && found.namespaceId
      ? found.namespaceId === String(namespaceId)
      : found.namespace.toLowerCase() === namespace.toLowerCase();
  if (!here) return { id, found, skipped: 'elsewhere' };
  if (found.pendingDeletion) return { id, found, skipped: 'pending_deletion' };
  return { id, found, skipped: null };
};

/**
 * Delete a repository `locateProviderRepo` found deletable: Gitlab by its id,
 * Github (no delete by id) by the owner and name the lookup returned. One it
 * said to leave is left. A 404 on the delete means it went since the lookup
 * (another delete got there first): `not_found`. Any other failure throws.
 */
export const deleteLocatedRepo = async ({
  gitProvider,
  gitOrganization,
  located,
}: {
  gitProvider: GitProvider;
  gitOrganization: RepoDeleteOrganization;
  located: LocatedRepo;
}): Promise<{ deleted: boolean; skipped: RepoDeleteSkip | null }> => {
  if (located.skipped || !located.found) {
    return { deleted: false, skipped: located.skipped ?? 'not_found' };
  }
  try {
    if (gitOrganization.provider === 'GITLAB') await gitProvider.deleteRepositoryById(located.id);
    else await gitProvider.deleteRepository(located.found.namespace, located.found.name);
  } catch (error: unknown) {
    if ((error as { status?: unknown } | null)?.status === 404) {
      return { deleted: false, skipped: 'not_found' };
    }
    throw error;
  }
  return { deleted: true, skipped: null };
};

/**
 * `locateProviderRepo`, then `deleteLocatedRepo`: delete the repository a
 * GitRepo row names, by its stored id, or say why it was left.
 */
export const deleteProviderRepoById = async (
  args: LocateArgs
): Promise<{ deleted: boolean; skipped: RepoDeleteSkip | null }> =>
  deleteLocatedRepo({
    gitProvider: args.gitProvider,
    gitOrganization: args.gitOrganization,
    located: await locateProviderRepo(args),
  });
