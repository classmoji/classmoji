import { describe, expect, it } from 'vitest';
import {
  repoDeleteMessage,
  reposLeftNote,
  teamMembersSkippedNote,
  teamProviderDeleteNote,
  teamProviderSkippedNote,
  teamProviderSkipReason,
} from '../gitWeb.ts';

describe('repoDeleteMessage', () => {
  it('keeps the plain success when the repository went on the provider too', () => {
    expect(repoDeleteMessage(null, false, 'Repository deleted')).toEqual({
      success: 'Repository deleted',
    });
  });

  it('says why the repository was left, in Github words', () => {
    expect(repoDeleteMessage('not_found', false, 'x')).toEqual({
      success: 'Removed from Classmoji',
      info: "Classmoji can't find the repository on Github (it was deleted, or Classmoji lost access to it).",
    });
    expect(repoDeleteMessage('elsewhere', false, 'x')).toEqual({
      success: 'Removed from Classmoji',
      info: 'The repository is in another organization now, so it was left there.',
    });
    expect(repoDeleteMessage('pending_deletion', false, 'x')).toEqual({
      success: 'Removed from Classmoji',
      info: 'The repository was already waiting to be deleted.',
    });
  });

  it('uses Gitlab words on Gitlab', () => {
    expect(repoDeleteMessage('not_found', true, 'x').info).toBe(
      "Classmoji can't find the repository on Gitlab (it was deleted, or Classmoji lost access to it)."
    );
    expect(repoDeleteMessage('elsewhere', true, 'x').info).toBe(
      'The repository is in another group now, so it was left there.'
    );
  });
});

describe('reposLeftNote', () => {
  it('says nothing when no repository was left', () => {
    expect(reposLeftNote({}, false)).toBeUndefined();
    expect(reposLeftNote({ not_found: 0 }, false)).toBeUndefined();
  });

  it('counts the team repositories left, one sentence per reason', () => {
    expect(reposLeftNote({ not_found: 2, elsewhere: 1, pending_deletion: 3 }, false)).toBe(
      "Classmoji can't find 2 of the team's repositories on Github (they were deleted, or Classmoji lost access to them). " +
        "One of the team's repositories is in another organization now, so it was left there. " +
        "3 of the team's repositories were already waiting to be deleted."
    );
  });

  it('uses Gitlab words on Gitlab', () => {
    expect(reposLeftNote({ elsewhere: 2 }, true)).toBe(
      "2 of the team's repositories are in another group now, so they were left there."
    );
  });
});

describe('teamProviderDeleteNote', () => {
  const note = (
    removedFromProvider: boolean,
    providerReposDeleted: number,
    providerReposLeft: Parameters<typeof reposLeftNote>[0] = {},
    isGitLab = false
  ) =>
    teamProviderDeleteNote(
      { removedFromProvider, providerReposDeleted, providerReposLeft },
      isGitLab
    );

  it('says whether the team was deleted or already gone', () => {
    expect(note(true, 0)).toBe('The team was deleted on Github.');
    expect(note(false, 0)).toBe('The team was already gone on Github.');
  });

  it('counts the repositories deleted, all of them or some', () => {
    expect(note(true, 1)).toBe(
      "The team was deleted on Github. The team's repository was deleted on Github."
    );
    expect(note(true, 3)).toBe(
      "The team was deleted on Github. The team's 3 repositories were deleted on Github."
    );
    expect(note(true, 1, { pending_deletion: 1 })).toBe(
      'The team was deleted on Github. ' +
        "One of the team's repositories was deleted on Github. " +
        "One of the team's repositories was already waiting to be deleted."
    );
    expect(note(false, 2, { not_found: 1 })).toBe(
      'The team was already gone on Github. ' +
        "2 of the team's repositories were deleted on Github. " +
        "Classmoji can't find one of the team's repositories on Github (it was deleted, or Classmoji lost access to it)."
    );
  });

  it('says when none was deleted, and why', () => {
    expect(note(true, 0, { elsewhere: 2 })).toBe(
      'The team was deleted on Github. ' +
        "None of the team's repositories were deleted on Github. " +
        "2 of the team's repositories are in another organization now, so they were left there."
    );
  });

  it('uses Gitlab words on Gitlab', () => {
    expect(note(false, 1, { elsewhere: 1 }, true)).toBe(
      'The team was already gone on Gitlab. ' +
        "One of the team's repositories was deleted on Gitlab. " +
        "One of the team's repositories is in another group now, so it was left there."
    );
  });

  it('says a team not linked to a Github team changed nothing there, or deleted no team', () => {
    const unlinked = (deleted: number) =>
      teamProviderDeleteNote(
        {
          removedFromProvider: false,
          providerReposDeleted: deleted,
          providerReposLeft: {},
          providerTeamLeft: true,
        },
        false
      );
    expect(unlinked(0)).toBe(
      "This team isn't linked to a Github team, so nothing was changed on Github."
    );
    expect(unlinked(2)).toBe(
      "This team isn't linked to a Github team, so no team was deleted on Github. " +
        "The team's 2 repositories were deleted on Github."
    );
  });
});

describe('teamProviderSkippedNote', () => {
  it('says why Github was left as it was', () => {
    expect(teamProviderSkippedNote('not_own')).toBe(
      "This team isn't linked to a Github team, so nothing was changed on Github."
    );
    expect(teamProviderSkippedNote('gone')).toBe(
      "This team's Github team was deleted or can't be reached, so nothing was changed on Github."
    );
  });
});

describe('teamProviderSkipReason', () => {
  it('says each state in one wording, about any team', () => {
    expect(teamProviderSkipReason('not_own', 'The team red')).toBe(
      "The team red isn't linked to a Github team"
    );
    expect(teamProviderSkipReason('gone', 'The team red')).toBe(
      "The team red's Github team was deleted or can't be reached"
    );
  });
});

describe('teamMembersSkippedNote', () => {
  it('says nothing changed on Github only when no login reached it', () => {
    expect(teamMembersSkippedNote('gone', ['ada', 'grace'], 0)).toBe(
      teamProviderSkippedNote('gone')
    );
  });

  it('names the logins added in Classmoji only when the team went partway through', () => {
    const note = teamMembersSkippedNote('gone', ['grace', 'lin'], 1);
    expect(note).toBe(
      "This team's Github team was deleted or can't be reached partway through, so grace, lin " +
        'were added in Classmoji only; the 1 added before that was added on Github.'
    );
    expect(note).not.toContain('nothing was changed');
    expect(teamMembersSkippedNote('gone', [], 2)).toBe(
      "This team's Github team was deleted or can't be reached partway through; the 2 added " +
        'before that were added on Github.'
    );
  });
});
