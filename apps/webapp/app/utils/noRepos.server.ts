import { redirect } from 'react-router';
import { studentsWithoutGit } from '@classmoji/utils';

/**
 * A classroom whose students need no git account has no student repositories:
 * a repository screen opened by its address goes to `page` under the same role
 * prefix and classroom instead (its links are hidden). Call it after the gate.
 */
export const redirectWithoutRepos = (
  classroom: { students_use_git?: boolean | null },
  url: URL,
  page = 'assignments'
): void => {
  if (!studentsWithoutGit(classroom)) return;
  const [, role, slug] = url.pathname.split('/');
  throw redirect(`/${role}/${slug}/${page}`);
};
