/**
 * The team picker's labels (memberPickerLabels): a name alone while it is
 * unique; two students with one name told apart by login, else email, else
 * the start of the user id (a learner an LMS launch enrolled has no login,
 * and may have no email).
 */
import { describe, expect, it } from 'vitest';
import { memberPickerLabels } from '~/utils/memberPickerLabels';

describe('memberPickerLabels', () => {
  it('shows a unique name alone, and a login when there is no name', () => {
    const labels = memberPickerLabels([
      { id: 'u-1', name: 'Ada Lovelace', login: 'ada' },
      { id: 'u-2', name: null, login: 'grace' },
      { id: 'u-3', name: '  ', login: null },
    ]);
    expect(labels.get('u-1')).toBe('Ada Lovelace');
    expect(labels.get('u-2')).toBe('grace');
    expect(labels.get('u-3')).toBe('Unnamed student');
  });

  it('tells same-named students apart by what each has', () => {
    const labels = memberPickerLabels([
      { id: 'aaaaaaaa-1111', name: 'Sam Lee', login: 'samlee' },
      { id: 'bbbbbbbb-2222', name: 'sam lee', login: null, email: 'sam@school.test' },
      { id: 'cccccccc-3333', name: 'Sam Lee', login: null, email: null },
    ]);
    expect(labels.get('aaaaaaaa-1111')).toBe('Sam Lee (samlee)');
    expect(labels.get('bbbbbbbb-2222')).toBe('sam lee (sam@school.test)');
    expect(labels.get('cccccccc-3333')).toBe('Sam Lee (id cccccccc)');
    expect(new Set(labels.values()).size).toBe(3);
  });

  it('falls back to the id when two would get the same tell (masked addresses alike)', () => {
    const labels = memberPickerLabels([
      { id: 'aaaaaaaa-1111', name: 'Alan Turing', login: null, email: 'al…@school.test' },
      { id: 'bbbbbbbb-2222', name: 'Alan Turing', login: null, email: 'al…@school.test' },
      { id: 'cccccccc-3333', name: 'Alan Turing', login: 'aturing', email: 'al…@school.test' },
    ]);
    expect(labels.get('aaaaaaaa-1111')).toBe('Alan Turing (id aaaaaaaa)');
    expect(labels.get('bbbbbbbb-2222')).toBe('Alan Turing (id bbbbbbbb)');
    expect(labels.get('cccccccc-3333')).toBe('Alan Turing (aturing)');
  });
});
