import { describe, expect, it } from 'vitest';
import { repoDeleteMessage, reposLeftNote } from '../gitWeb.ts';

describe('repoDeleteMessage', () => {
  it('keeps the plain success when the repository went on the provider too', () => {
    expect(repoDeleteMessage(null, false, 'Repository deleted')).toEqual({
      success: 'Repository deleted',
    });
  });

  it('says why the repository was left, in Github words', () => {
    expect(repoDeleteMessage('not_found', false, 'x')).toEqual({
      success: 'Removed from Classmoji',
      info: "Classmoji can't reach the repository on Github (it was deleted, or the app lost access to it), so it was left as it was.",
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
      "Classmoji can't reach the repository on Gitlab (it was deleted, or the app lost access to it), so it was left as it was."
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
      "Classmoji can't reach 2 of the team's repositories on Github (they were deleted, or the app lost access to them), so they were left as they were. " +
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
