/**
 * A repository's team tag must be one of its own classroom's tags, against a
 * REAL Postgres: `repository.create` and `repository.update` (the writers the
 * assignment form, the repository form and the MCP share) refuse a tag of
 * another classroom, or a tag id that is not a string, with
 * 'Tag not found in classroom' and write nothing; the classroom's own tag, no
 * tag, and clearing the tag still work. A tag's teams are read inside the
 * classroom (`team.findByTagId`): a repository row that names another
 * classroom's tag gets no teams, whatever teams carry that tag.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms, tags, teams and
 * repositories). Skipped unless DATABASE_URL names a LOCAL, non-shared
 * database, like the other integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';

const repository = await import('../repository.service.ts');
const team = await import('../team.service.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('a repository names a tag of its own classroom (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  let serial = 0;

  interface Fixture {
    classroomId: string;
    tagId: string;
    teamId: string;
  }
  let X: Fixture;
  let Y: Fixture;

  const makeClassroom = async (label: string): Promise<Fixture> => {
    const row = await prisma.classroom.create({
      data: {
        slug: `repotag-${label}-${suite}`,
        git_org_id: orgId,
        name: `Repository tag ${label} ${suite}`,
        content_namespace: `repotag-${label}-${suite}`,
        content_repo: `content-repotag-${label}-${suite}`,
      },
      select: { id: true },
    });
    const tag = await prisma.tag.create({
      data: { classroom_id: row.id, name: `teams-${label}` },
      select: { id: true },
    });
    const team = await prisma.team.create({
      data: {
        classroom_id: row.id,
        name: `Team ${label}`,
        slug: `team-${label}-${suite}`,
      },
      select: { id: true },
    });
    await prisma.teamTag.create({
      data: { tag_id: tag.id, team_id: team.id },
    });
    return { classroomId: row.id, tagId: tag.id, teamId: team.id };
  };

  const groupData = (f: Fixture, tagId: unknown) =>
    ({
      classroom_id: f.classroomId,
      title: `Team lab ${++serial} ${suite}`,
      template: 'org/template',
      type: 'GROUP',
      team_formation_mode: 'INSTRUCTOR',
      tag_id: tagId,
    }) as Parameters<typeof repository.create>[0];

  const repositoriesIn = (f: Fixture) =>
    prisma.repository.findMany({
      where: { classroom_id: f.classroomId },
      select: { id: true, tag_id: true },
    });

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `repotag-${suite}`,
        login: `rt-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
    });
    orgId = org.id;
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
  });

  it("create: refuses classroom Y's tag in classroom X and writes nothing", async () => {
    const before = await repositoriesIn(X);
    await expect(repository.create(groupData(X, Y.tagId), null)).rejects.toThrow(
      'Tag not found in classroom'
    );
    expect(await repositoriesIn(X)).toEqual(before);
  });

  it('create: refuses a tag id that is not a string and writes nothing', async () => {
    const before = await repositoriesIn(X);
    for (const bad of [42, { set: Y.tagId }, [X.tagId]]) {
      await expect(repository.create(groupData(X, bad), null)).rejects.toThrow(
        'Tag not found in classroom'
      );
    }
    expect(await repositoriesIn(X)).toEqual(before);
  });

  it("create: takes the classroom's own tag, and no tag", async () => {
    const tagged = await repository.create(groupData(X, X.tagId), null);
    expect(tagged.repository.tag_id).toBe(X.tagId);
    expect((await team.findByTagId(X.classroomId, X.tagId)).map(t => t.slug)).toEqual([
      `team-x-${suite}`,
    ]);

    const untagged = await repository.create(groupData(X, null), null);
    expect(untagged.repository.tag_id).toBeNull();
    const individual = await repository.create(
      {
        classroom_id: X.classroomId,
        title: `Solo lab ${++serial} ${suite}`,
        template: 'org/template',
        type: 'INDIVIDUAL',
      },
      null
    );
    expect(individual.repository.tag_id).toBeNull();
  });

  it("update: refuses classroom Y's tag, takes X's own, and clears", async () => {
    const { repository: row } = await repository.create(groupData(X, null), null);

    await expect(
      repository.update(row.id, { tag_id: Y.tagId }, X.classroomId, null)
    ).rejects.toThrow('Tag not found in classroom');
    await expect(
      repository.update(row.id, { tag_id: { set: Y.tagId } }, X.classroomId, null)
    ).rejects.toThrow('Tag not found in classroom');
    expect((await prisma.repository.findUnique({ where: { id: row.id } }))?.tag_id).toBeNull();

    await repository.update(row.id, { tag_id: X.tagId }, X.classroomId, null);
    expect((await prisma.repository.findUnique({ where: { id: row.id } }))?.tag_id).toBe(X.tagId);

    await repository.update(row.id, { tag_id: null }, X.classroomId, null);
    expect((await prisma.repository.findUnique({ where: { id: row.id } }))?.tag_id).toBeNull();
  });

  it("findByTagId: a repository of X naming Y's tag gets no teams", async () => {
    // Written directly: the repository service refuses this row.
    const row = await prisma.repository.create({
      data: { ...groupData(X, Y.tagId), slug: `foreign-tag-${suite}` } as never,
      select: { classroom_id: true, tag_id: true },
    });
    expect(row.tag_id).toBe(Y.tagId);
    expect(await team.findByTagId(row.classroom_id, row.tag_id!)).toEqual([]);

    // Even when one of X's own teams carries Y's tag.
    await prisma.teamTag.create({ data: { tag_id: Y.tagId, team_id: X.teamId } });
    expect(await team.findByTagId(row.classroom_id, row.tag_id!)).toEqual([]);

    // No tag (the column cleared) has no teams.
    expect(await team.findByTagId(X.classroomId, null)).toEqual([]);

    // Y's own reads are unchanged.
    expect((await team.findByTagId(Y.classroomId, Y.tagId)).map(t => t.slug)).toEqual([
      `team-y-${suite}`,
    ]);
  });
});
