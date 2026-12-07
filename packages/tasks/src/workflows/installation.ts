import { task } from '@trigger.dev/sdk';
import { retryOnGitBlip } from '../helpers/gitRetry.ts';
import { retryOnDatabaseBlip } from '../helpers/databaseRetry.ts';
import getPrisma from '@classmoji/database';
import {
  GitHubProvider,
  type InstallationAuditEvent,
  clearInstallationIfMatches,
  recordInstallationChange,
  setInstallationIdIfDifferent,
  validateInstallationIdentity,
} from '@classmoji/services';

interface InstallationPayload {
  installation: {
    id: number;
    account: { id: number; login: string; [key: string]: unknown };
    [key: string]: unknown;
  };
  /** Who acted on Github (only the login is read, for the system rows). */
  sender?: { login?: unknown } | null;
  [key: string]: unknown;
}

/** The task ids, and the sources of the system rows their changes get. */
const CREATED_SOURCE = 'webhook-new_installation_handler';
const UNINSTALLED_SOURCE = 'webhook-app_uninstalled_handler';
const SUSPENDED_SOURCE = 'webhook-app_suspended_handler';
const UNSUSPENDED_SOURCE = 'webhook-app_unsuspended_handler';

interface AdoptResult {
  success: true;
  /** Set when the delivery was refused; absent when the id was written. */
  skipped?: string;
}

/**
 * Read the installation back from GitHub, check it is ours for this account,
 * and write its id onto the org.
 *
 * Shared by `installation.created` and `installation.unsuspend` because they
 * are the same claim made for two different reasons — one after an install, one
 * after a suspension is lifted — and the checks that make the claim safe must
 * not drift apart between them.
 *
 * The payload is NOT trusted on its own. Webhook deliveries are retried, can
 * arrive minutes late, and can be replayed — so a delivery for an installation
 * that has since been removed would otherwise write an id that mints no token.
 * The live read answers three things the payload cannot: that the installation
 * still exists (404 → stale, ignore it), that it belongs to the account the
 * payload named, and that it is this app's and not suspended.
 *
 * @param {InstallationPayload} payload - The webhook delivery.
 * @param {string} label - Log prefix naming the delivery, e.g. `installation.created`.
 * @returns {Promise<AdoptResult>}
 */
const adoptInstallation = async (
  payload: InstallationPayload,
  label: string,
  audit: { source: string; event: InstallationAuditEvent }
): Promise<AdoptResult> => {
  const {
    installation: { id: installationId, account },
  } = payload;

  let live;
  try {
    const { data } = await GitHubProvider.getAppOctokit().rest.apps.getInstallation({
      installation_id: Number(installationId),
    });
    live = data;
  } catch (error: unknown) {
    if ((error as { status?: number })?.status === 404) {
      // The installation is gone — a replayed or long-delayed delivery.
      // Writing its id would leave the org looking connected to nothing.
      console.warn(`[${label}] installation=${installationId} no longer exists`);
      return { success: true, skipped: 'stale' as const };
    }
    throw error;
  }

  const validation = validateInstallationIdentity(live, { providerId: String(account.id) });
  if (!validation.ok) {
    console.warn(`[${label}] installation=${installationId} rejected: ${validation.reason}`);
    return { success: true, skipped: validation.reason };
  }

  // Whether this delivery changes the org's installation: the id is written
  // first only where it differs, and each classroom of the org gets a system
  // row when it did (a redelivery, or a new org with no classroom, gets none).
  // The upsert below writes the same id, as it always did.
  const changed = await setInstallationIdIfDifferent({
    providerId: validation.synced.provider_id,
    installationId: validation.synced.github_installation_id,
  });
  if (changed > 0) {
    await recordInstallationChange({
      providerId: validation.synced.provider_id,
      source: audit.source,
      event: audit.event,
      installationId: validation.synced.github_installation_id,
      sender: payload.sender?.login,
    });
  }

  // GitHub has just confirmed this installation is live FOR THIS ACCOUNT, so
  // the id may be written unconditionally — unlike the repair path, this is
  // not a guess that could clobber a better answer.
  await getPrisma().gitOrganization.upsert({
    where: {
      provider_provider_id: {
        provider: 'GITHUB',
        provider_id: validation.synced.provider_id,
      },
    },
    update: {
      github_installation_id: validation.synced.github_installation_id,
      login: validation.synced.login, // Update in case org was renamed
    },
    create: {
      provider: 'GITHUB',
      provider_id: validation.synced.provider_id,
      login: validation.synced.login,
      github_installation_id: validation.synced.github_installation_id,
    },
  });

  return { success: true };
};

/**
 * Handle new GitHub App installation
 * Only creates/updates GitOrganization record.
 * Classroom creation happens via the UI.
 */
export const newInstallationHandlerTask = task({
  id: CREATED_SOURCE,
  // Github does not redeliver a webhook whose task failed. Safe to repeat: an upsert.
  ...retryOnGitBlip,
  run: async (payload: InstallationPayload) =>
    adoptInstallation(payload, 'installation.created', {
      source: CREATED_SOURCE,
      event: 'installation_created',
    }),
});

/**
 * Handle GitHub App uninstallation
 * Clears the installation ID so we know the app is no longer installed
 *
 * Scoped to the installation that was actually removed. Clearing by account id
 * alone let a stale or replayed `installation.deleted` wipe the id a LATER
 * reinstall had already written, silently disconnecting an org whose app is
 * installed and fine. A delivery that no longer matches clears nothing.
 */
export const appUninstalledHandlerTask = task({
  id: UNINSTALLED_SOURCE,
  // Database only, and the clear is conditional, so safe to repeat.
  ...retryOnDatabaseBlip,
  run: async (payload: InstallationPayload) => {
    const {
      installation: { id: installationId, account },
    } = payload;

    const cleared = await clearInstallationIfMatches({
      providerId: String(account.id),
      installationId: String(installationId),
    });
    // Only the delivery whose clear landed records it, once per classroom.
    if (cleared > 0) {
      await recordInstallationChange({
        providerId: String(account.id),
        source: UNINSTALLED_SOURCE,
        event: 'installation_deleted',
        installationId: String(installationId),
        sender: payload.sender?.login,
      });
    }

    return { success: true, cleared };
  },
});

/**
 * Handle a GitHub App installation being SUSPENDED.
 *
 * A suspended installation still exists but mints no tokens, so an org holding
 * its id looks connected and fails every call. Treat it exactly like an
 * uninstall: clear the id, scoped to the installation the delivery names, so a
 * replayed suspend cannot wipe an id a later reinstall wrote. `unsuspend` puts
 * it back after re-validating against live GitHub.
 */
export const appSuspendedHandlerTask = task({
  id: SUSPENDED_SOURCE,
  // Database only, and the clear is conditional, so safe to repeat.
  ...retryOnDatabaseBlip,
  run: async (payload: InstallationPayload) => {
    const {
      installation: { id: installationId, account },
    } = payload;

    const cleared = await clearInstallationIfMatches({
      providerId: String(account.id),
      installationId: String(installationId),
    });
    // Only the delivery whose clear landed records it, once per classroom.
    if (cleared > 0) {
      await recordInstallationChange({
        providerId: String(account.id),
        source: SUSPENDED_SOURCE,
        event: 'installation_suspended',
        installationId: String(installationId),
        sender: payload.sender?.login,
      });
    }

    return { success: true, cleared };
  },
});

/**
 * Handle a suspension being LIFTED.
 *
 * The same claim `installation.created` makes, and for the same reason: the id
 * is usable again. It re-reads live state rather than trusting the delivery,
 * because a replayed `unsuspend` for an installation that has since been
 * removed — or re-suspended — must write nothing.
 */
export const appUnsuspendedHandlerTask = task({
  id: UNSUSPENDED_SOURCE,
  // Same adoption as a new installation, so the same retry.
  ...retryOnGitBlip,
  run: async (payload: InstallationPayload) =>
    adoptInstallation(payload, 'installation.unsuspend', {
      source: UNSUSPENDED_SOURCE,
      event: 'installation_unsuspended',
    }),
});
