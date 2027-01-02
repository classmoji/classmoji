/**
 * The "Code exercises" switch on the Content settings tab: whether one
 * classroom's pages and decks run code exercises
 * (`Classroom.code_exercises_enabled`).
 *
 * The route action gates (OWNER + classroom open to writes) and hands the
 * gate's result here, so the rest can be tested without the route's view layer.
 *
 * Turning on is refused where this deployment has no runner. Turning off never
 * is: the next token request is refused from then on, and a page or deck opened
 * from then on shows the code only.
 */

import { ActionTypes } from '~/constants/actionTypes';

export const CODE_EXERCISES_TOOL = 'web:settings.code_exercises';

export const CODE_EXERCISES_COPY = {
  on: 'Code exercises turned on',
  off: 'Code exercises turned off',
  unavailable: 'Code exercises are not available on this server.',
  invalid: 'Choose on or off.',
} as const;

export interface CodeExercisesDeps {
  /** Whether this deployment has a runner. */
  configured: () => boolean;
  /** Write `Classroom.code_exercises_enabled`. */
  writeFlag: (classroomId: string, enabled: boolean) => Promise<unknown>;
  /** Record the change (never throws). */
  audit: (entry: {
    classroomId: string;
    userId: string;
    role: string | undefined;
    action: string;
    resourceType: 'CONTENT_SETTINGS';
    resourceId: string;
    metadata: { tool: string } & Record<string, unknown>;
  }) => Promise<unknown>;
}

export type CodeExercisesResult =
  | { success: string; action: string }
  | { error: string; action: string };

export async function setCodeExercises(
  {
    classroom,
    userId,
    role,
    enabled,
  }: {
    classroom: { id: string; code_exercises_enabled?: boolean | null };
    userId: string;
    role: string | undefined;
    enabled: unknown;
  },
  deps: CodeExercisesDeps
): Promise<CodeExercisesResult> {
  const action = ActionTypes.SAVE_CODE_EXERCISES;
  if (typeof enabled !== 'boolean') return { error: CODE_EXERCISES_COPY.invalid, action };
  if (enabled && !deps.configured()) return { error: CODE_EXERCISES_COPY.unavailable, action };

  const success = enabled ? CODE_EXERCISES_COPY.on : CODE_EXERCISES_COPY.off;
  const current = classroom.code_exercises_enabled === true;
  if (enabled === current) return { success, action };

  await deps.writeFlag(classroom.id, enabled);
  await deps.audit({
    classroomId: classroom.id,
    userId,
    role,
    action: 'UPDATE',
    resourceType: 'CONTENT_SETTINGS',
    resourceId: classroom.id,
    metadata: {
      tool: CODE_EXERCISES_TOOL,
      field: 'code_exercises_enabled',
      from: current,
      value: enabled,
    },
  });
  return { success, action };
}
