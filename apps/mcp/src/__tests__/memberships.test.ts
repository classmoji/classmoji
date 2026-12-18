/**
 * The identity surface lists one entry per classroom, with every role held
 * there (#846): a user holding three roles in one classroom used to see it
 * three times, STUDENT before OWNER.
 */

import { describe, expect, it } from 'vitest';
import { summarizeMemberships } from '../memberships.ts';

const row = (id: string, role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT', slug = id) => ({
  id,
  slug,
  name: `Class ${id}`,
  status: 'ACTIVE',
  is_archived: false,
  git_organization: { login: 'org' },
  membership: { role },
});

describe('summarizeMemberships', () => {
  it('folds every role held in one classroom into one entry, highest first', () => {
    const out = summarizeMemberships([
      row('c1', 'ASSISTANT'),
      row('c2', 'STUDENT'),
      row('c1', 'STUDENT'),
      row('c1', 'OWNER'),
    ]);

    expect(out).toEqual([
      {
        classroom: 'org/c1',
        name: 'Class c1',
        role: 'OWNER',
        roles: ['OWNER', 'ASSISTANT', 'STUDENT'],
        status: 'ACTIVE',
        is_archived: false,
        // The home of the highest role held: the owner's dashboard.
        url: 'http://localhost:3000/admin/c1/dashboard',
      },
      {
        classroom: 'org/c2',
        name: 'Class c2',
        role: 'STUDENT',
        roles: ['STUDENT'],
        status: 'ACTIVE',
        is_archived: false,
        // A student's classroom index (it opens the class's landing page).
        url: 'http://localhost:3000/student/c2',
      },
    ]);
  });

  it('links each classroom in the tree of the highest role within the role ceiling', () => {
    const out = summarizeMemberships(
      [row('c1', 'OWNER'), row('c1', 'STUDENT'), row('c2', 'TEACHER')],
      'STUDENT'
    );
    expect(out.map(m => [m.role, m.url])).toEqual([
      ['OWNER', 'http://localhost:3000/student/c1'],
      // The ceiling leaves no role here: no link rather than one past it.
      ['TEACHER', null],
    ]);
  });

  it('keeps two classrooms with the same slug apart (by id)', () => {
    const out = summarizeMemberships([row('a', 'OWNER', 'cs1'), row('b', 'STUDENT', 'cs1')]);
    expect(out).toHaveLength(2);
  });

  it('lists a repeated role once', () => {
    expect(summarizeMemberships([row('c1', 'TEACHER'), row('c1', 'TEACHER')])[0].roles).toEqual([
      'TEACHER',
    ]);
  });

  it('returns nothing for no memberships', () => {
    expect(summarizeMemberships([])).toEqual([]);
  });
});
