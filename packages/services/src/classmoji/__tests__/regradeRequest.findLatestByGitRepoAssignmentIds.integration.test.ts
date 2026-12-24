/**
 * `regradeRequest.findLatestByGitRepoAssignmentIds`: the bulk lookup the
 * per-assignment grading page and the grading queue use to show a "Regrade
 * requested" / "View regrade" button, against a real Postgres.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import getPrisma from '@classmoji/database';
import * as regradeRequest from '../regradeRequest.service.ts';
import { RUN_DB_SUITES, createTwoClassrooms, type TwoClassrooms } from './helpers/twoClassrooms.ts';

describe.skipIf(!RUN_DB_SUITES)(
  'regradeRequest.findLatestByGitRepoAssignmentIds (integration)',
  () => {
    let fx: TwoClassrooms;

    beforeAll(async () => {
      fx = await createTwoClassrooms('latestregrade');
    });

    afterAll(async () => {
      await fx?.teardown();
    });

    it('returns an empty map for no ids, without querying', async () => {
      expect(await regradeRequest.findLatestByGitRepoAssignmentIds([])).toEqual(new Map());
    });

    it('is empty when a submission has no regrade request', async () => {
      const result = await regradeRequest.findLatestByGitRepoAssignmentIds([fx.X.submissionId]);
      expect(result.size).toBe(0);
    });

    it('carries an open request, and a resolved one too, each with its status', async () => {
      const prisma = getPrisma();
      const open = await prisma.regradeRequest.create({
        data: {
          classroom_id: fx.X.id,
          git_repo_assignment_id: fx.X.submissionId,
          student_id: fx.X.studentId,
          student_comment: 'Please look again',
          previous_grade: ['score-80'],
          created_at: new Date('2026-03-01T00:00:00.000Z'),
        },
      });
      const resolver = await prisma.user.create({ data: { name: 'Resolver' } });
      const resolved = await prisma.regradeRequest.create({
        data: {
          classroom_id: fx.Y.id,
          git_repo_assignment_id: fx.Y.submissionId,
          student_id: fx.Y.studentId,
          status: 'DENIED',
          resolved_by_id: resolver.id,
          resolved_at: new Date('2026-03-02T00:00:00.000Z'),
          grader_comment: 'Grade stands',
          created_at: new Date('2026-03-01T00:00:00.000Z'),
        },
      });

      const result = await regradeRequest.findLatestByGitRepoAssignmentIds([
        fx.X.submissionId,
        fx.Y.submissionId,
      ]);

      expect(result.size).toBe(2);
      expect(result.get(fx.X.submissionId)).toEqual({
        id: open.id,
        student_comment: 'Please look again',
        previous_grade: ['score-80'],
        created_at: open.created_at,
        status: 'IN_REVIEW',
        resolved_by: null,
        resolved_at: null,
        grader_comment: null,
      });
      expect(result.get(fx.Y.submissionId)).toEqual({
        id: resolved.id,
        student_comment: null,
        previous_grade: [],
        created_at: resolved.created_at,
        status: 'DENIED',
        resolved_by: { id: resolver.id, name: 'Resolver' },
        resolved_at: resolved.resolved_at,
        grader_comment: 'Grade stands',
      });
    });

    it('keeps only the newest request per submission, whatever its status', async () => {
      const prisma = getPrisma();
      await prisma.regradeRequest.updateMany({
        where: { git_repo_assignment_id: fx.X.submissionId },
        data: { status: 'DENIED', resolved_at: new Date() },
      });
      await prisma.regradeRequest.create({
        data: {
          classroom_id: fx.X.id,
          git_repo_assignment_id: fx.X.submissionId,
          student_id: fx.X.studentId,
          student_comment: 'older ask',
          created_at: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
      const newer = await prisma.regradeRequest.create({
        data: {
          classroom_id: fx.X.id,
          git_repo_assignment_id: fx.X.submissionId,
          student_id: fx.X.studentId,
          student_comment: 'newer ask',
          created_at: new Date('2026-04-01T00:00:00.000Z'),
        },
      });

      const result = await regradeRequest.findLatestByGitRepoAssignmentIds([fx.X.submissionId]);
      expect(result.size).toBe(1);
      expect(result.get(fx.X.submissionId)?.id).toBe(newer.id);
      expect(result.get(fx.X.submissionId)?.student_comment).toBe('newer ask');
    });
  }
);
