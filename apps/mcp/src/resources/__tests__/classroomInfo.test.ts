/**
 * `classroom-info` reports the learner-name mode in force (the settings page's
 * effective mode), not only the stored setting, which is null when the owner
 * never chose and a Coursera link then shortens names.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../mcp/registry.ts';

const learnerNameMode = vi.hoisted(() => vi.fn(async (_id: string) => 'first_initial'));
vi.mock('@classmoji/services/learner-name', () => ({ learnerNameMode }));
const codeExercisesConfigured = vi.hoisted(() => vi.fn(() => true));
vi.mock('@classmoji/services/code-exercises', () => ({ codeExercisesConfigured }));

const { classroomInfoResource } = await import('../classroomInfo.ts');

const ctx = {
  viewer: { userId: 'user-1', clientId: 'c', scopes: new Set(['read']) },
  classroom: {
    classroomId: 'class-1',
    role: 'OWNER',
    status: 'ACTIVE',
    membership: { id: 'm-1', role: 'OWNER' },
    classroom: {
      id: 'class-1',
      slug: 'w26',
      name: 'W26',
      status: 'ACTIVE',
      is_archived: false,
      settings: { learner_name_display: null },
      git_organization: { login: 'org', provider: 'GITHUB', base_url: null },
    },
    timezone: null,
    effectiveTimezone: { timeZone: 'UTC', source: 'default' },
  },
} as unknown as ToolContext;

describe('classroom-info', () => {
  it('names the learner-name mode in force beside the stored setting', async () => {
    const out = (await classroomInfoResource.handler(
      { org: 'org', slug: 'w26' },
      ctx,
      new URL('classmoji://classroom/org/w26/info')
    )) as Record<string, unknown>;
    expect(learnerNameMode).toHaveBeenCalledWith('class-1');
    expect(out.learner_names).toBe('first_initial');
    expect((out.settings as Record<string, unknown>).learner_name_display).toBeNull();
  });

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [undefined, false],
  ])('tells the code exercises switch (%s) and whether code can run (%s)', async (on, can) => {
    codeExercisesConfigured.mockReturnValue(can);
    const { classroom } = ctx as unknown as { classroom: { classroom: object } };
    const out = (await classroomInfoResource.handler(
      { org: 'org', slug: 'w26' },
      {
        ...ctx,
        classroom: {
          ...classroom,
          classroom: { ...classroom.classroom, code_exercises_enabled: on },
        },
      } as unknown as ToolContext,
      new URL('classmoji://classroom/org/w26/info')
    )) as Record<string, unknown>;
    expect(out.code_exercises_enabled).toBe(on === true);
    expect(out.code_exercises_available).toBe(can);
  });
});
