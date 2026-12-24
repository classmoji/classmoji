/** "Removed students": what it says of the LMS side, only in a class linked to an LMS. */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({ fetcher: null, notify: () => {} }) }));

import RemovedStudents from '../RemovedStudents';

const text = (lmsLinked: boolean, inviteLinkOn = false) =>
  renderToStaticMarkup(
    <RemovedStudents students={[]} lmsLinked={lmsLinked} inviteLinkOn={inviteLinkOn} />
  );

describe('RemovedStudents', () => {
  it('speaks of the LMS course in a class linked to one, and not in any other', () => {
    expect(text(true)).toContain('any LMS login linked to it here');
    expect(text(true)).toContain('remove them there too');
    expect(text(false)).not.toContain('LMS');
    for (const linked of [true, false]) {
      expect(text(linked)).toContain('stays blocked until you let them back in or add them back.');
    }
  });

  it('says a new account could join by the invite link while it is on, in a class with no LMS', () => {
    const line = 'While the invite link is on, they could join again with a new account.';
    expect(text(false, true)).toContain(line);
    expect(text(false, false)).not.toContain('invite link');
    expect(text(true, true)).not.toContain('invite link');
  });
});
