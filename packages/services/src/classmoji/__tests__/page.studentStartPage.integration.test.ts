/**
 * `page.findStudentStartPage` and `page.findPublishedForClassroom` against a
 * REAL Postgres: each answers only the classroom's own pages, and only
 * published ones; the stored `show_in_student_menu` column plays no part.
 * Classroom X vs Y.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import getPrisma from '@classmoji/database';
import { findPublishedForClassroom, findStudentStartPage } from '../page.service.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('page.findStudentStartPage and findPublishedForClassroom', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  let owner: string;
  let X: string;
  let Y: string;
  const ids: Record<string, string> = {};

  const classroom = async (label: string) =>
    (
      await prisma.classroom.create({
        data: {
          slug: `startpage-svc-${label}-${suite}`,
          git_org_id: orgId,
          name: `Start page ${label} ${suite}`,
          content_namespace: `startpage-svc-${label}-${suite}`,
          content_repo: `content-startpage-svc-${label}-${suite}`,
        },
        select: { id: true },
      })
    ).id;
  const page = async (classroomId: string, label: string, extra: Record<string, boolean>) =>
    (
      await prisma.page.create({
        data: {
          classroom_id: classroomId,
          title: `${label} ${suite}`,
          slug: `${label}-${suite}`,
          content_path: `pages/${label}-${suite}`,
          created_by: owner,
          ...extra,
        },
        select: { id: true },
      })
    ).id;

  beforeAll(async () => {
    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `startpage-svc-${suite}`,
          login: `sps-${suite}`,
          github_installation_id: `inst-${suite}`,
        },
      })
    ).id;
    owner = (
      await prisma.user.create({
        data: { email: `startpage-svc-${suite}@example.test`, name: 'Owner' },
        select: { id: true },
      })
    ).id;
    X = await classroom('x');
    Y = await classroom('y');
    ids.x = await page(X, 'welcome', { is_draft: false });
    ids.y = await page(Y, 'elsewhere', { is_draft: false });
    ids.draft = await page(X, 'draft', { show_in_student_menu: true, is_draft: true });
    // A stored menu flag left off: still a published page like any other.
    ids.unflagged = await page(X, 'basics', { show_in_student_menu: false, is_draft: false });
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (owner) await prisma.user.delete({ where: { id: owner } }).catch(() => {});
  });

  it("answers a published page of the classroom's own, whatever its stored menu flag", async () => {
    expect(await findStudentStartPage(X, ids.x)).toEqual({ id: ids.x });
    expect(await findStudentStartPage(Y, ids.y)).toEqual({ id: ids.y });
    expect(await findStudentStartPage(X, ids.unflagged)).toEqual({ id: ids.unflagged });
  });

  it("never answers another classroom's page", async () => {
    expect(await findStudentStartPage(X, ids.y)).toBeNull();
    expect(await findStudentStartPage(Y, ids.x)).toBeNull();
  });

  it('answers no draft', async () => {
    expect(await findStudentStartPage(X, ids.draft)).toBeNull();
  });

  it("lists the classroom's own published pages by title, id and title only", async () => {
    expect(await findPublishedForClassroom(X)).toEqual([
      { id: ids.unflagged, title: `basics ${suite}` },
      { id: ids.x, title: `welcome ${suite}` },
    ]);
    expect(await findPublishedForClassroom(Y)).toEqual([
      { id: ids.y, title: `elsewhere ${suite}` },
    ]);
  });
});
