import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The Github App's events, as the `webhook-github` task hands them to
 * `handleGithubEvent`: which task each one starts, with what, and which start
 * nothing. Trigger.dev has checked the delivery's signature before any of
 * this runs, so there is no signature to test here.
 */

const triggers = {
  closed: vi.fn().mockResolvedValue(undefined),
  memberAdded: vi.fn().mockResolvedValue(undefined),
  newInstall: vi.fn().mockResolvedValue(undefined),
  deleted: vi.fn().mockResolvedValue(undefined),
  reopened: vi.fn().mockResolvedValue(undefined),
  appUninstalled: vi.fn().mockResolvedValue(undefined),
  appSuspended: vi.fn().mockResolvedValue(undefined),
  appUnsuspended: vi.fn().mockResolvedValue(undefined),
  push: vi.fn().mockResolvedValue(undefined),
  contentSync: vi.fn().mockResolvedValue(undefined),
};

// The handler asks the database whether an issue or an org is ours BEFORE
// triggering anything: a Trigger.dev run is billed, and the App is installed
// on organizations that never made a classroom. By default every lookup here
// answers "found" so the dispatch tests below stay about dispatch; the gating
// tests flip them to null.
const gitRepoAssignmentFindUnique = vi.fn();
const classroomFindFirst = vi.fn();

vi.mock('@classmoji/database', () => {
  const prisma = () => ({
    gitRepoAssignment: { findUnique: gitRepoAssignmentFindUnique },
    classroom: { findFirst: classroomFindFirst },
  });
  return { getPrisma: prisma, default: prisma };
});

vi.mock('../../index.ts', () => ({
  default: {
    repositoryAssignmentClosedHandlerTask: { trigger: triggers.closed },
    memberAddedHandlerTask: { trigger: triggers.memberAdded },
    newInstallationHandlerTask: { trigger: triggers.newInstall },
    repositoryAssignmentDeletedHandlerTask: { trigger: triggers.deleted },
    repositoryAssignmentReopenedHandlerTask: { trigger: triggers.reopened },
    appUninstalledHandlerTask: { trigger: triggers.appUninstalled },
    appSuspendedHandlerTask: { trigger: triggers.appSuspended },
    appUnsuspendedHandlerTask: { trigger: triggers.appUnsuspended },
    repositoryPushHandlerTask: { trigger: triggers.push },
    contentAssetsSyncTask: { trigger: triggers.contentSync },
  },
}));

const github = await import('../github.ts');

/**
 * A delivery is outside input: these bodies carry fields the handler's own
 * type does not list, as Github's do.
 */
const handleGithubEvent = (event: string | null | undefined, body: unknown): Promise<void> =>
  github.handleGithubEvent(event, body as Parameters<typeof github.handleGithubEvent>[1]);

const nothingTriggered = () => Object.values(triggers).every(t => t.mock.calls.length === 0);

describe('handleGithubEvent', () => {
  beforeEach(() => {
    Object.values(triggers).forEach(t => t.mockClear());
    gitRepoAssignmentFindUnique.mockReset().mockResolvedValue({ id: 'gra-1' });
    classroomFindFirst.mockReset().mockResolvedValue({ id: 'classroom-1' });
  });

  it('triggers closed handler for an issue close event', async () => {
    await handleGithubEvent('issues', {
      action: 'closed',
      issue: { id: 1, number: 7 },
    });

    expect(triggers.closed).toHaveBeenCalledTimes(1);
    // The handler must receive the webhook payload (action + issue), not an
    // empty/placeholder object — otherwise the downstream task can't resolve
    // which assignment closed.
    expect(triggers.closed).toHaveBeenCalledWith({
      action: 'closed',
      issue: { id: 1, number: 7 },
    });
  });

  it('hands the payload on whole, non-ASCII text included', async () => {
    const payload = {
      action: 'closed',
      issue: { id: 1, number: 7, title: 'café — 日本語 — 🎓' },
      sender: { login: 'alice' },
    };
    await handleGithubEvent('issues', payload);

    expect(triggers.closed).toHaveBeenCalledWith(payload);
  });

  it('triggers the reopened handler for an issue reopen event', async () => {
    await handleGithubEvent('issues', {
      action: 'reopened',
      issue: { id: 1, number: 7 },
    });

    expect(triggers.reopened).toHaveBeenCalledTimes(1);
    expect(triggers.reopened).toHaveBeenCalledWith({
      action: 'reopened',
      issue: { id: 1, number: 7 },
    });
    expect(triggers.closed).not.toHaveBeenCalled();
  });

  it('does not trigger closed handler when payload has no issue', async () => {
    await handleGithubEvent('issues', { action: 'closed' });

    expect(nothingTriggered()).toBe(true);
    expect(gitRepoAssignmentFindUnique).not.toHaveBeenCalled();
  });

  it('does not trigger closed handler for a pull_request close', async () => {
    // `pull_request.closed` shares the action word but carries no issue and is
    // not an assignment repo event.
    await handleGithubEvent('pull_request', {
      action: 'closed',
      pull_request: { id: 1, number: 7 },
    });

    expect(nothingTriggered()).toBe(true);
  });

  it('triggers memberAdded for organization.member_added', async () => {
    const payload = {
      action: 'member_added',
      member: { login: 'alice' },
      organization: { id: 5, login: 'cs-org' },
    };
    await handleGithubEvent('organization', payload);

    expect(triggers.memberAdded).toHaveBeenCalledTimes(1);
    expect(triggers.memberAdded).toHaveBeenCalledWith(payload);
  });

  it('does not trigger memberAdded for team.member_added', async () => {
    await handleGithubEvent('team', {
      action: 'member_added',
      member: { login: 'alice' },
      organization: { id: 5, login: 'cs-org' },
    });

    expect(nothingTriggered()).toBe(true);
  });

  it('triggers newInstallation for installation.created', async () => {
    const payload = { action: 'created', installation: { id: 99 } };
    await handleGithubEvent('installation', payload);

    expect(triggers.newInstall).toHaveBeenCalledTimes(1);
    expect(triggers.newInstall).toHaveBeenCalledWith(payload);
  });

  it('does not trigger newInstallation for a created action on another event', async () => {
    // GitHub reuses `created` across events (repository, project_card, issue
    // comment, …). Only the `installation` event may write an installation id.
    await handleGithubEvent('repository', {
      action: 'created',
      installation: { id: 99 },
      repository: { id: 1 },
    });

    expect(nothingTriggered()).toBe(true);
  });

  it('does not trigger newInstallation for installation_repositories.added', async () => {
    await handleGithubEvent('installation_repositories', {
      action: 'added',
      installation: { id: 99 },
    });

    expect(nothingTriggered()).toBe(true);
  });

  it('triggers appUninstalled for installation.deleted', async () => {
    const payload = { action: 'deleted', installation: { id: 99 } };
    await handleGithubEvent('installation', payload);

    expect(triggers.appUninstalled).toHaveBeenCalledTimes(1);
    expect(triggers.appUninstalled).toHaveBeenCalledWith(payload);
    expect(triggers.deleted).not.toHaveBeenCalled();
  });

  it('does not trigger appUninstalled for a deleted action on another event', async () => {
    await handleGithubEvent('repository', {
      action: 'deleted',
      installation: { id: 99 },
      repository: { id: 1 },
    });

    expect(nothingTriggered()).toBe(true);
  });

  it('triggers appSuspended for installation.suspend', async () => {
    // A suspended installation mints no tokens, so the org has to stop
    // claiming it is connected — the same clear an uninstall does.
    const payload = { action: 'suspend', installation: { id: 99 } };
    await handleGithubEvent('installation', payload);

    expect(triggers.appSuspended).toHaveBeenCalledTimes(1);
    expect(triggers.appSuspended).toHaveBeenCalledWith(payload);
    expect(triggers.appUninstalled).not.toHaveBeenCalled();
    expect(triggers.newInstall).not.toHaveBeenCalled();
  });

  it('triggers appUnsuspended for installation.unsuspend', async () => {
    const payload = { action: 'unsuspend', installation: { id: 99 } };
    await handleGithubEvent('installation', payload);

    expect(triggers.appUnsuspended).toHaveBeenCalledTimes(1);
    expect(triggers.appUnsuspended).toHaveBeenCalledWith(payload);
    expect(triggers.appSuspended).not.toHaveBeenCalled();
  });

  it('does not trigger the suspend handlers for another event', async () => {
    // `suspend`/`unsuspend` are also sent for `member`, so the event name is
    // what decides — never the action word on its own.
    await handleGithubEvent('member', {
      action: 'suspend',
      installation: { id: 99 },
      member: { login: 'alice' },
    });

    expect(nothingTriggered()).toBe(true);
  });

  it('does not trigger an installation handler when the payload carries no installation', async () => {
    for (const action of ['created', 'deleted', 'suspend', 'unsuspend']) {
      await handleGithubEvent('installation', { action });
    }

    expect(nothingTriggered()).toBe(true);
  });

  it('triggers repositoryAssignmentDeleted for issues.deleted', async () => {
    const payload = { action: 'deleted', issue: { id: 1 } };
    await handleGithubEvent('issues', payload);

    expect(triggers.deleted).toHaveBeenCalledTimes(1);
    expect(triggers.deleted).toHaveBeenCalledWith(payload);
    expect(triggers.appUninstalled).not.toHaveBeenCalled();
  });

  describe('events from organizations that are not ours', () => {
    // The App is installed on orgs that never made a classroom, or made one
    // and moved on. GitHub still sends every issue they close and every
    // member they add. Each of those must cost one indexed read, never a run.

    it('does not trigger the closed handler for an issue no assignment submits through', async () => {
      gitRepoAssignmentFindUnique.mockResolvedValue(null);

      await handleGithubEvent('issues', {
        action: 'closed',
        issue: { id: 4242, number: 9 },
      });

      expect(nothingTriggered()).toBe(true);
      // Looked up by the GitHub issue id, which is the row's provider id.
      expect(gitRepoAssignmentFindUnique).toHaveBeenCalledTimes(1);
      expect(gitRepoAssignmentFindUnique).toHaveBeenCalledWith({
        where: {
          provider_provider_id: { provider: 'GITHUB', provider_id: '4242' },
        },
        select: { id: true },
      });
    });

    it('does not trigger the reopened or deleted handlers for an unknown issue', async () => {
      gitRepoAssignmentFindUnique.mockResolvedValue(null);

      for (const action of ['reopened', 'deleted']) {
        await handleGithubEvent('issues', { action, issue: { id: 4242 } });
      }

      expect(nothingTriggered()).toBe(true);
      expect(gitRepoAssignmentFindUnique).toHaveBeenCalledTimes(2);
    });

    it('does not trigger memberAdded for an organization with no classroom', async () => {
      // A GitOrganization row is not enough: installing the App creates one,
      // and an org that stopped there has joiners with nothing to activate.
      classroomFindFirst.mockResolvedValue(null);

      await handleGithubEvent('organization', {
        action: 'member_added',
        member: { login: 'alice' },
        organization: { id: 777, login: 'someone-elses-org' },
      });

      expect(nothingTriggered()).toBe(true);
      expect(classroomFindFirst).toHaveBeenCalledWith({
        where: { git_organization: { provider: 'GITHUB', provider_id: '777' } },
        select: { id: true },
      });
    });

    it('does not trigger memberAdded when the payload carries no organization', async () => {
      await handleGithubEvent('organization', {
        action: 'member_added',
        member: { login: 'alice' },
      });

      expect(nothingTriggered()).toBe(true);
      expect(classroomFindFirst).not.toHaveBeenCalled();
    });

    it('does not consult the database for installation events', async () => {
      // Installation events are rare and always about us; they are not gated.
      await handleGithubEvent('installation', {
        action: 'created',
        installation: { id: 99 },
      });

      expect(triggers.newInstall).toHaveBeenCalledTimes(1);
      expect(gitRepoAssignmentFindUnique).not.toHaveBeenCalled();
      expect(classroomFindFirst).not.toHaveBeenCalled();
    });
  });

  it('triggers nothing for an unknown action', async () => {
    await handleGithubEvent('issues', {
      action: 'totally_unknown_action_xyz',
      issue: { id: 1 },
    });

    expect(nothingTriggered()).toBe(true);
    expect(gitRepoAssignmentFindUnique).not.toHaveBeenCalled();
  });

  it('triggers nothing when the event name is absent', async () => {
    const payload = { action: 'closed', issue: { id: 1, number: 7 } };
    await handleGithubEvent(null, payload);
    await handleGithubEvent(undefined, payload);
    await handleGithubEvent('', payload);

    expect(nothingTriggered()).toBe(true);
    expect(gitRepoAssignmentFindUnique).not.toHaveBeenCalled();
  });

  it('triggers nothing for a payload with no action, or one that is not a string', async () => {
    await handleGithubEvent('issues', { issue: { id: 1 } });
    await handleGithubEvent('issues', { action: 7, issue: { id: 1 } } as never);
    // A handler-map key is `event.action`; an action cannot smuggle one in.
    await handleGithubEvent('issues', { action: 'closed.x', issue: { id: 1 } });

    expect(nothingTriggered()).toBe(true);
  });

  it('does not throw on an empty or null body', async () => {
    await expect(handleGithubEvent('issues', {})).resolves.toBeUndefined();
    await expect(handleGithubEvent('issues', null as never)).resolves.toBeUndefined();
    await expect(handleGithubEvent('push', {})).resolves.toBeUndefined();

    expect(nothingTriggered()).toBe(true);
  });

  it('lets a trigger failure fail the run, so it is retried', async () => {
    triggers.closed.mockRejectedValueOnce(new Error('trigger.dev down'));

    await expect(
      handleGithubEvent('issues', { action: 'closed', issue: { id: 1 } })
    ).rejects.toThrow('trigger.dev down');
  });

  it('lets a database failure fail the run, so it is retried', async () => {
    gitRepoAssignmentFindUnique.mockRejectedValueOnce(new Error('db down'));

    await expect(
      handleGithubEvent('issues', { action: 'closed', issue: { id: 1 } })
    ).rejects.toThrow('db down');
    expect(nothingTriggered()).toBe(true);
  });
});
