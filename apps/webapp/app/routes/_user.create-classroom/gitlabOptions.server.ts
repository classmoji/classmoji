import { ClassmojiService } from '@classmoji/services';

export type { GitLabOptions } from '@classmoji/services';

/**
 * What the Gitlab side of "create classroom" can offer this user. The read
 * lives in `ClassmojiService.classroomCreateOptions`.
 */
export const loadGitLabOptions = (userId: string) =>
  ClassmojiService.classroomCreateOptions.loadGitLabOptions(userId);
