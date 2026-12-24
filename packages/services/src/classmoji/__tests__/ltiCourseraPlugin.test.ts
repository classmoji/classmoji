/**
 * `courseraPluginLink`: the course link a plugin download names, only when
 * it is this classroom's and on a Coursera platform; another classroom's link
 * is refused as missing and marked `foreign`.
 */
import { describe, expect, it } from 'vitest';

import { LtiRefusal, courseraPluginLink } from '../lti.service.ts';

const LINKS: Record<string, { id: string; classroom_id: string; platform_id: string }> = {
  'link-x': { id: 'link-x', classroom_id: 'class-x', platform_id: 'coursera' },
  'link-canvas': { id: 'link-canvas', classroom_id: 'class-x', platform_id: 'canvas' },
  'link-y': { id: 'link-y', classroom_id: 'class-y', platform_id: 'coursera' },
};
const db = {
  ltiCourseLink: {
    findUnique: async ({ where }: { where: { id: string } }) => LINKS[where.id] ?? null,
  },
  ltiPlatform: {
    findUnique: async ({ where }: { where: { id: string } }) => ({ kind: where.id }),
  },
} as never;

const refusal = async (linkId: string) =>
  courseraPluginLink({ linkId, classroomId: 'class-x' }, db).then(
    () => null,
    (error: unknown) => error as InstanceType<typeof LtiRefusal>
  );

describe('courseraPluginLink', () => {
  it('names a Coursera link of this classroom', async () => {
    expect(await courseraPluginLink({ linkId: 'link-x', classroomId: 'class-x' }, db)).toEqual({
      id: 'link-x',
    });
  });

  it('refuses a missing link and a link of another platform as missing', async () => {
    for (const id of ['nope', 'link-canvas']) {
      const error = await refusal(id);
      expect(error).toBeInstanceOf(LtiRefusal);
      expect(error).toMatchObject({ code: 'not_found', foreign: false });
    }
  });

  it('refuses another classroom’s link as missing, marked foreign', async () => {
    expect(await refusal('link-y')).toMatchObject({ code: 'not_found', foreign: true });
  });
});
