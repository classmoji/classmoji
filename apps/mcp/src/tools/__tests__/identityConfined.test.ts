/**
 * The identity surface (`whoami`, `my_classrooms` and the `me` resource)
 * lists a confined launch session's token (an LMS learner's turn) its one
 * classroom, as STUDENT, even when the learner holds memberships elsewhere;
 * a full session's token lists every classroom as before.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Viewer } from '../../auth/resolveViewer.ts';
import type { ToolContext } from '../../mcp/registry.ts';

const findByUserId = vi.fn();

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    user: { findById: async (id: string) => ({ id, name: 'Ada Learner', accounts: [] }) },
    classroom: { findByUserId: (...args: unknown[]) => findByUserId(...args) },
  },
}));

const { whoamiTool } = await import('../whoami.ts');
const { myClassroomsTool } = await import('../reads.ts');
const { meResource } = await import('../../resources/me.ts');

const row = (id: string, role: 'ASSISTANT' | 'STUDENT') => ({
  id,
  slug: id,
  name: `Class ${id}`,
  status: 'ACTIVE',
  is_archived: false,
  git_organization: { login: 'org' },
  membership: { role },
});

const base: Viewer = { userId: 'learner-1', clientId: 'c', scopes: new Set(['read']) };
const confined: Viewer = { ...base, confined: { sessionId: 'conf-1', classroomId: 'class-a' } };

const ctxOf = (viewer: Viewer): ToolContext => ({ viewer });
const toolPayload = async (tool: typeof whoamiTool, viewer: Viewer) => {
  const result = await (
    tool.handler as (a: unknown, c: ToolContext) => Promise<{ content: Array<{ text: string }> }>
  )({}, ctxOf(viewer));
  return JSON.parse(result.content[0].text);
};
const classroomsOf = (payload: { memberships: Array<{ classroom: string; roles: string[] }> }) =>
  payload.memberships.map(m => [m.classroom, m.roles]);

beforeEach(() => {
  findByUserId.mockReset();
  // A student in two classrooms, and (for the rule) an assistant in the first.
  findByUserId.mockResolvedValue([
    row('class-a', 'ASSISTANT'),
    row('class-a', 'STUDENT'),
    row('class-b', 'STUDENT'),
  ]);
});

describe('the identity surface for a confined token', () => {
  // MUTATION: drop visibleMemberships from whoami → class-b listed; fails.
  it('whoami lists its one classroom, as STUDENT', async () => {
    expect(classroomsOf(await toolPayload(whoamiTool, confined))).toEqual([
      ['org/class-a', ['STUDENT']],
    ]);
  });

  // MUTATION: drop visibleMemberships from the me resource → class-b listed; fails.
  it('my_classrooms and the me resource list its one classroom, as STUDENT', async () => {
    expect(
      classroomsOf(await toolPayload(myClassroomsTool as typeof whoamiTool, confined))
    ).toEqual([['org/class-a', ['STUDENT']]]);
    const me = await meResource.handler({}, ctxOf(confined), new URL('classmoji://me'));
    expect(classroomsOf(me as never)).toEqual([['org/class-a', ['STUDENT']]]);
  });

  it('a full session’s token lists every classroom and role', async () => {
    expect(classroomsOf(await toolPayload(whoamiTool, base))).toEqual([
      ['org/class-a', ['ASSISTANT', 'STUDENT']],
      ['org/class-b', ['STUDENT']],
    ]);
  });
});
