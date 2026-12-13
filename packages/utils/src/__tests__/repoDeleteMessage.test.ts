import { describe, expect, it } from 'vitest';
import { repoDeleteMessage } from '../gitWeb.ts';

describe('repoDeleteMessage', () => {
  it('keeps the plain success when the repository went on the provider too', () => {
    expect(repoDeleteMessage(null, false, 'Repository deleted')).toEqual({
      success: 'Repository deleted',
    });
  });

  it('says why the repository was left, in Github words', () => {
    expect(repoDeleteMessage('not_found', false, 'x')).toEqual({
      success: 'Removed from Classmoji',
      info: 'The repository was already gone from Github.',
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
      'The repository was already gone from Gitlab.'
    );
    expect(repoDeleteMessage('elsewhere', true, 'x').info).toBe(
      'The repository is in another group now, so it was left there.'
    );
  });
});
