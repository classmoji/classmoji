import { parseGitlabId, type RepoDeleteSkip } from '@classmoji/utils';
import type { GitProvider } from './GitProvider.ts';

interface RepoDeleteOrganization {
  provider: string;
  gitlab_instance_id?: string | null;
}

/**
 * Delete on Github or Gitlab the repository a GitRepo row names, found by the
 * provider id stored on the row, never by the stored name (which a rename
 * frees for another repository).
 *
 * - On Gitlab the stored id must be one of the organization's instance, or it
 *   throws and nothing is touched.
 * - It is deleted only when it is still in `namespace` (compared by
 *   `namespaceId` when given, so a renamed organization still matches) and not
 *   already waiting to be deleted: Gitlab by its id, Github (no delete by id)
 *   by the owner and name the lookup returned.
 * - Otherwise it is left, and the answer says why (`skipped`). A 404 on the
 *   delete itself means it went since the lookup (another delete got there
 *   first): `not_found`.
 *
 * Any other failure throws, so the caller keeps its row.
 */
export const deleteProviderRepoById = async ({
  gitProvider,
  gitOrganization,
  providerId,
  namespace,
  namespaceId,
}: {
  gitProvider: GitProvider;
  gitOrganization: RepoDeleteOrganization;
  /** As stored on the GitRepo row (instance-scoped on a self-managed Gitlab). */
  providerId: string;
  /** Where the class's repos live: the org login, or the Gitlab projects subgroup path. */
  namespace: string;
  /** The id of that org, when known (Github: the organization's provider id). */
  namespaceId?: string | null;
}): Promise<{ deleted: boolean; skipped: RepoDeleteSkip | null }> => {
  const isGitlab = gitOrganization.provider === 'GITLAB';
  let id = providerId;
  if (isGitlab) {
    const { instanceId, rawId } = parseGitlabId(providerId);
    if (instanceId !== (gitOrganization.gitlab_instance_id ?? null)) {
      throw new Error(`Repo id ${providerId} is not one of this organization's Gitlab instance`);
    }
    id = rawId;
  }

  const found = await gitProvider.getRepositoryById(id);
  if (!found) return { deleted: false, skipped: 'not_found' };
  const here =
    namespaceId && found.namespaceId
      ? found.namespaceId === String(namespaceId)
      : found.namespace.toLowerCase() === namespace.toLowerCase();
  if (!here) return { deleted: false, skipped: 'elsewhere' };
  if (found.pendingDeletion) return { deleted: false, skipped: 'pending_deletion' };

  try {
    if (isGitlab) await gitProvider.deleteRepositoryById(id);
    else await gitProvider.deleteRepository(found.namespace, found.name);
  } catch (error: unknown) {
    if ((error as { status?: unknown } | null)?.status === 404) {
      return { deleted: false, skipped: 'not_found' };
    }
    throw error;
  }
  return { deleted: true, skipped: null };
};
