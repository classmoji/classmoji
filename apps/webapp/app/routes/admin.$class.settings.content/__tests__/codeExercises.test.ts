/**
 * The "Code exercises" switch (Classroom.code_exercises_enabled): one write and
 * one audit row per change, nothing for an unchanged or malformed value, and
 * turning on only where the deployment has a runner.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  CODE_EXERCISES_COPY,
  CODE_EXERCISES_TOOL,
  setCodeExercises,
} from '../codeExercises.server';

const deps = (configured = true) => ({
  configured: () => configured,
  writeFlag: vi.fn().mockResolvedValue({}),
  audit: vi.fn().mockResolvedValue({}),
});

const input = (current: boolean, enabled: unknown) => ({
  classroom: { id: 'class-1', code_exercises_enabled: current },
  userId: 'user-1',
  role: 'OWNER',
  enabled,
});

describe('setCodeExercises', () => {
  it('writes the column and one audit row', async () => {
    const d = deps();
    expect(await setCodeExercises(input(false, true), d)).toMatchObject({
      success: CODE_EXERCISES_COPY.on,
    });
    expect(d.writeFlag).toHaveBeenCalledExactlyOnceWith('class-1', true);
    expect(d.audit).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'class-1',
      userId: 'user-1',
      role: 'OWNER',
      action: 'UPDATE',
      resourceType: 'CONTENT_SETTINGS',
      resourceId: 'class-1',
      metadata: {
        tool: CODE_EXERCISES_TOOL,
        field: 'code_exercises_enabled',
        from: false,
        value: true,
      },
    });
  });

  it('turns off without a runner, but not on', async () => {
    const off = deps(false);
    expect(await setCodeExercises(input(true, false), off)).toMatchObject({
      success: CODE_EXERCISES_COPY.off,
    });
    expect(off.writeFlag).toHaveBeenCalledExactlyOnceWith('class-1', false);

    const on = deps(false);
    expect(await setCodeExercises(input(false, true), on)).toMatchObject({
      error: CODE_EXERCISES_COPY.unavailable,
    });
    expect(on.writeFlag).not.toHaveBeenCalled();
    expect(on.audit).not.toHaveBeenCalled();
  });

  it.each([
    ['an unchanged value', true, true],
    ['a string', false, 'true'],
    ['nothing', false, undefined],
  ])('writes nothing for %s', async (_name, current, enabled) => {
    const d = deps();
    await setCodeExercises(input(current, enabled), d);
    expect(d.writeFlag).not.toHaveBeenCalled();
    expect(d.audit).not.toHaveBeenCalled();
  });
});
