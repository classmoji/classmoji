import { ClassmojiService } from '@classmoji/services';

/**
 * The classrooms this user may import FROM: ones they own or teach, as an
 * accepted member. The read lives in `ClassmojiService.classroomCreateOptions`,
 * shared with every other caller that creates a classroom for a person.
 */
export const loadImportableClassrooms = (userId: string) =>
  ClassmojiService.classroomCreateOptions.loadImportableClassrooms(userId);
