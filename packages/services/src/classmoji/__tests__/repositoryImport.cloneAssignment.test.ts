/**
 * repositoryImport.cloneAssignment — what a class-to-class import copies of a
 * repository assignment. Prisma is replaced by the transaction client the
 * function takes as its last argument.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@classmoji/database', () => ({ default: () => ({}) }));

const { cloneAssignment } = await import('../repositoryImport.service.ts');

const SOURCE = {
  id: 'a-src',
  module_id: 'mod-src',
  type: 'REPO',
  submission_mode: 'REPO',
  feedback_place: 'IN_APP',
  repository_id: 'repo-src',
  quiz_id: null,
  form_id: null,
  title: 'Lab 1',
  weight: 20,
  is_extra_credit: false,
  is_published: true,
  description: 'Do the lab.',
  student_deadline: new Date('2026-10-01T00:00:00Z'),
  grader_deadline: new Date('2026-10-05T00:00:00Z'),
  release_at: new Date('2026-09-20T00:00:00Z'),
  tokens_per_hour: 3,
  grades_released: true,
};

const makeTx = (source: Record<string, unknown> = SOURCE) => ({
  assignment: {
    findUnique: vi.fn(async () => source),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'a-new',
      ...data,
    })),
  },
});

describe('cloneAssignment', () => {
  it('keeps how it is submitted: a push assignment stays a push assignment', async () => {
    const tx = makeTx();
    await cloneAssignment('a-src', 'repo-dst', 'mod-dst', {}, tx as never);
    expect(tx.assignment.create.mock.calls[0][0].data).toMatchObject({
      module_id: 'mod-dst',
      type: 'REPO',
      repository_id: 'repo-dst',
      submission_mode: 'REPO',
      feedback_place: 'IN_APP',
      // Imports never publish or release anything, and strip dates by default.
      is_published: false,
      grades_released: false,
      student_deadline: null,
    });
  });

  it('keeps an issue assignment whose feedback goes on the issue', async () => {
    const tx = makeTx({ ...SOURCE, submission_mode: 'ISSUE', feedback_place: 'ISSUE' });
    await cloneAssignment('a-src', 'repo-dst', 'mod-dst', {}, tx as never);
    expect(tx.assignment.create.mock.calls[0][0].data).toMatchObject({
      submission_mode: 'ISSUE',
      feedback_place: 'ISSUE',
    });
  });
});
