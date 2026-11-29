/**
 * `page.quickUpdateRecorded` against a REAL Postgres: it answers which fields
 * its write changed, from the values it replaced (read under the page row's
 * lock), so MCP page_update writes a row only for a change. A repeat of the
 * same write changes nothing; another page is never touched; a title taken in
 * the classroom throws the unique violation and changes nothing.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades its classrooms and pages). Skipped
 * unless DATABASE_URL names a LOCAL, non-shared database, like the other
 * integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import { quickUpdateRecorded } from '../page.service.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('page quickUpdateRecorded (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  let userId: string;
  let classroomId: string;

  const makePage = (title: string) =>
    prisma.page.create({
      data: {
        classroom_id: classroomId,
        title,
        content_path: `pages/${title}`,
        created_by: userId,
      },
    });

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `pqu-${suite}`, login: `pqu-${suite}` },
    });
    orgId = org.id;
    userId = (
      await prisma.user.create({
        data: { email: `pqu-${suite}@example.test`, name: 'Page Update' },
      })
    ).id;
    classroomId = (
      await prisma.classroom.create({
        data: {
          slug: `pqu-${suite}`,
          git_org_id: orgId,
          name: `Page Update ${suite}`,
          content_namespace: `pqu-${suite}`,
          content_repo: `content-pqu-${suite}`,
        },
      })
    ).id;
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  });

  it('answers the fields it changed; a repeat changes none', async () => {
    const page = await makePage(`a-${suite}`);
    const other = await makePage(`b-${suite}`);

    const first = await quickUpdateRecorded(page.id, { width: 2, show_in_student_menu: true });
    // width was already 2: only the menu flag changed.
    expect(first.changedFields).toEqual(['show_in_student_menu']);
    expect(first.page.show_in_student_menu).toBe(true);

    const repeat = await quickUpdateRecorded(page.id, { width: 2, show_in_student_menu: true });
    expect(repeat.changedFields).toEqual([]);

    const renamed = await quickUpdateRecorded(page.id, { title: `a2-${suite}`, menu_order: 3 });
    expect(renamed.changedFields).toEqual(['title', 'menu_order']);

    // The other page is untouched.
    expect(await prisma.page.findUnique({ where: { id: other.id } })).toMatchObject({
      title: other.title,
      show_in_student_menu: false,
    });
  });

  it('a title taken in the classroom throws and changes nothing', async () => {
    const page = await makePage(`c-${suite}`);
    await makePage(`d-${suite}`);

    await expect(
      quickUpdateRecorded(page.id, { title: `d-${suite}`, is_public: true })
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(await prisma.page.findUnique({ where: { id: page.id } })).toMatchObject({
      title: `c-${suite}`,
      is_public: false,
    });
  });
});
