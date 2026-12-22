/** "Removed students": what it says of the LMS side, only in a class linked to an LMS. */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({ fetcher: null, notify: () => {} }) }));

import RemovedStudents from '../RemovedStudents';

const text = (lmsLinked: boolean) =>
  renderToStaticMarkup(<RemovedStudents students={[]} lmsLinked={lmsLinked} />);

describe('RemovedStudents', () => {
  it('speaks of the LMS course in a class linked to one, and not in any other', () => {
    expect(text(true)).toContain('any LMS login linked to it here');
    expect(text(true)).toContain('remove them there too');
    expect(text(false)).not.toContain('LMS');
    for (const linked of [true, false]) {
      expect(text(linked)).toContain('stays blocked until you let them back in or add them back.');
    }
  });
});
