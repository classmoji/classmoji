/**
 * The LMS notices say the true thing for each case: one rate limit sentence
 * answers every limited request, a launch and a deep linking request alike,
 * and each deep linking refusal has its own sentence.
 */

import { describe, expect, it } from 'vitest';
import { LTI_NOTICES, ltiNotice } from '../ltiNotices.ts';

describe('LTI notices', () => {
  it('a rate limit names neither a launch nor items', () => {
    const { title, body } = LTI_NOTICES.busy;
    expect(`${title} ${body}`).not.toMatch(/launch|item/i);
  });

  it('each deep linking refusal has its own title', () => {
    const reasons = [
      'deep_link_learner',
      'deep_link_unsupported',
      'deep_link_unreadable',
      'deep_link_not_set_up',
      'deep_link_not_approved',
      'deep_link_not_proven',
      'deep_link_wrong_address',
      'deep_link_refused',
    ] as const;
    const titles = reasons.map(reason => LTI_NOTICES[reason].title);
    expect(new Set(titles).size).toBe(reasons.length);
  });

  it('an unknown reason reads as refused', () => {
    expect(ltiNotice('nope')).toBe(LTI_NOTICES.refused);
  });
});
