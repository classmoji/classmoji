/**
 * The row a finished class-to-class import writes, through the REAL writers
 * against a real Postgres: `importFinishedAuditData` handed to
 * `recordForActor` (the person who started the attempt) and to `recordSystem`
 * (no actor, with `requested_by`), as packages/tasks classroom-import hands
 * them. Both are stored whole, in the classroom imported into, with nothing
 * in the source classroom.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and audit rows). Skipped
 * unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';

const audit = await import('../audit.service.ts');
const { importFinishedAuditData } = await import('../importProgress.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('import_finished rows through the real writers (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId = '';
  let userId = '';
  let destination = '';
  let source = '';

  const makeClassroom = async (label: string) =>
    (
      await prisma.classroom.create({
        data: {
          slug: `importaudit-${label}-${suite}`,
          git_org_id: orgId,
          name: `Import audit ${label} ${suite}`,
          content_namespace: `importaudit-${label}-${suite}`,
          content_repo: `content-importaudit-${label}-${suite}`,
        },
        select: { id: true },
      })
    ).id;

  beforeAll(async () => {
    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `importaudit-${suite}`,
          login: `ia-${suite}`,
          github_installation_id: `inst-${suite}`,
        },
      })
    ).id;
    destination = await makeClassroom('new');
    source = await makeClassroom('old');
    userId = (
      await prisma.user.create({
        data: { email: `importaudit-${suite}@example.test` },
        select: { id: true },
      })
    ).id;
    await prisma.classroomMembership.create({
      data: {
        classroom_id: destination,
        user_id: userId,
        role: 'OWNER',
        has_accepted_invite: true,
      },
    });
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  });

  const job = {
    status: 'COMPLETED',
    phase: null,
    get source_classroom_id() {
      return source;
    },
    progress: { counts: { repositories: 2, pages: 7, settings: true } },
    warnings: ['one item skipped'],
  };

  it('stores the actor row and the system row whole, in the destination only', async () => {
    const data = importFinishedAuditData(job)!;
    const row = {
      classroomId: destination,
      resourceType: 'IMPORT_JOB' as const,
      resourceId: `job-${suite}`,
      action: 'UPDATE' as const,
    };

    await expect(
      audit.recordForActor(
        { userId, role: 'OWNER', tool: 'web:classroom.import', impersonatedBy: null },
        { ...row, data }
      )
    ).resolves.toEqual({ written: 1, missed: 0 });
    await expect(
      audit.recordSystem({
        ...row,
        source: 'classroom-import',
        data: { ...data, requested_by: userId },
      })
    ).resolves.toEqual({ written: true });

    const stored = await prisma.auditLog.findMany({
      where: { resource_id: `job-${suite}` },
      orderBy: { timestamp: 'asc' },
      select: {
        classroom_id: true,
        user_id: true,
        role: true,
        action: true,
        resource_type: true,
        data: true,
      },
    });
    const finished = {
      event: 'import_finished',
      status: 'partial',
      source_classroom_id: source,
      counts: {
        settings: true,
        repositories: 2,
        assignments: 0,
        quizzes: 0,
        forms: 0,
        grade_mappings: 0,
        calendar_events: 0,
        pages: 7,
        slides: 0,
        lexicon_terms: 0,
        media_files: 0,
        modules: 0,
        duplicated_templates: 0,
        content_links: 0,
        calendar_links: 0,
      },
      warnings: 1,
      notes: 0,
    };
    expect(stored).toEqual([
      {
        classroom_id: destination,
        user_id: userId,
        role: 'OWNER',
        action: 'UPDATE',
        resource_type: 'IMPORT_JOB',
        data: { ...finished, tool: 'web:classroom.import' },
      },
      {
        classroom_id: destination,
        user_id: null,
        role: null,
        action: 'UPDATE',
        resource_type: 'IMPORT_JOB',
        data: { ...finished, requested_by: userId, actor: 'system', tool: 'classroom-import' },
      },
    ]);
    expect(await prisma.auditLog.count({ where: { classroom_id: source } })).toBe(0);
  });
});
