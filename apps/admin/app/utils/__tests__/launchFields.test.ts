/**
 * A stored proof or bind launch as Ops → LTI shows it: words for its fields
 * and values, its time in the page's own format.
 */

import { describe, expect, it, vi } from 'vitest';
import { formatDateTime } from '../time';

vi.mock('~/utils/db.server', () => ({ prisma: {} }));

const { launchFields } = await import('../lti.server');

const AT = '2026-12-20T15:04:05.000Z';

describe('launchFields', () => {
  it('names every field a launch stores in words, its time as the page writes times', () => {
    expect(
      launchFields({
        name: 'Ada Lovelace',
        roles: ['Instructor', 'Administrator'],
        teaching_assistant: false,
        tenant: 'school.example.edu',
        host: 'canvas.school.edu',
        at: AT,
        course_title: 'Compilers',
      })
    ).toEqual([
      ['Course', 'Compilers'],
      ['LMS name', 'Ada Lovelace'],
      ['Roles', 'Instructor, Administrator'],
      ['Teaching assistant', 'no'],
      ['Tenant', 'school.example.edu'],
      ['LMS address', 'canvas.school.edu'],
      ['Launched', formatDateTime(AT)],
    ]);
    expect(launchFields({ teaching_assistant: true })).toEqual([['Teaching assistant', 'yes']]);
  });

  it('leaves out what the launch did not carry', () => {
    expect(launchFields({ name: null, roles: [], tenant: '', host: null })).toEqual([]);
    expect(launchFields(null)).toBeNull();
    expect(launchFields(['x'])).toBeNull();
  });

  it('shows a field it has no words for by its key, and a time it cannot read as stored', () => {
    expect(launchFields({ other_field: 'x', at: 'not a time' })).toEqual([
      ['Launched', 'not a time'],
      ['Other field', 'x'],
    ]);
  });
});
