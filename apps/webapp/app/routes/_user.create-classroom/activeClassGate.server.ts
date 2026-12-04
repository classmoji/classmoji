import { ClassmojiService } from '@classmoji/services';
import {
  finishArchiveAndContinue as finishWith,
  gateClassroomCreate as gateWith,
} from '@classmoji/services/classroom-create-gate';

/**
 * The Free plan's one-active-class rule at classroom creation:
 * `@classmoji/services/classroom-create-gate`, called with the lifecycle
 * service `ClassmojiService` holds.
 */
export {
  limitPayload,
  type ActiveClassLimitPayload,
  type CreateGate,
} from '@classmoji/services/classroom-create-gate';

export const gateClassroomCreate = (userId: string, archiveClassroomId: unknown) =>
  gateWith(userId, archiveClassroomId, ClassmojiService.classroomLifecycle);

/** The web's archive-and-continue, under its own tool name. */
export const finishArchiveAndContinue = (
  args: Omit<Parameters<typeof finishWith>[0], 'lifecycle' | 'tool'>
) =>
  finishWith({
    ...args,
    tool: 'web:classroom.create_archive_and_continue',
    lifecycle: ClassmojiService.classroomLifecycle,
  });
