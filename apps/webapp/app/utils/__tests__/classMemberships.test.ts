import { describe, expect, it } from 'vitest';
import { onePerClass, pickClassMembership, viewableRoles } from '../classMemberships';

const row = (classroom: string, role: string, accepted = true, test = false) => ({
  id: `${classroom}-${role}`,
  classroom,
  role,
  has_accepted_invite: accepted,
  is_test_student: test,
});

describe('class memberships (one card per class, "Switch role")', () => {
  it('shows a class creator once, at Owner, whatever the row order', () => {
    const rows = [
      row('x', 'STUDENT', true, true),
      row('x', 'ASSISTANT'),
      row('x', 'OWNER'),
      row('x', 'TEACHER'),
    ];
    expect(onePerClass(rows, r => r.classroom).map(r => r.id)).toEqual(['x-OWNER']);
    expect(onePerClass([...rows].reverse(), r => r.classroom).map(r => r.id)).toEqual(['x-OWNER']);
  });

  it('keeps one row per class across several classes', () => {
    const rows = [row('x', 'STUDENT'), row('y', 'TEACHER'), row('y', 'STUDENT'), row('x', 'OWNER')];
    expect(
      onePerClass(rows, r => r.classroom)
        .map(r => r.id)
        .sort()
    ).toEqual(['x-OWNER', 'y-TEACHER']);
  });

  it('prefers an accepted row over a higher pending invite', () => {
    expect(pickClassMembership([row('x', 'TEACHER', false), row('x', 'STUDENT')])?.id).toBe(
      'x-STUDENT'
    );
  });

  it('still shows a class whose only row is a pending invite', () => {
    expect(onePerClass([row('x', 'STUDENT', false)], r => r.classroom)).toHaveLength(1);
  });

  it('"Switch role" lists accepted roles only, most privileged first', () => {
    const rows = [
      row('x', 'STUDENT', true, true),
      row('x', 'TEACHER'),
      row('x', 'ASSISTANT', false),
      row('x', 'OWNER'),
    ];
    expect(viewableRoles(rows).map(r => r.role)).toEqual(['OWNER', 'TEACHER', 'STUDENT']);
  });
});
