import { ClassmojiService } from '@classmoji/services';

/**
 * The GitLab instance a user signs in with: the instance id of their GitLab
 * account (null: the default instance, gitlab.com), or undefined when they
 * have no GitLab account (`ClassmojiService.gitlabInstance.instanceForUser`).
 */
export const gitlabInstanceForUser = (userId: string): Promise<string | null | undefined> =>
  ClassmojiService.gitlabInstance.instanceForUser(userId);
