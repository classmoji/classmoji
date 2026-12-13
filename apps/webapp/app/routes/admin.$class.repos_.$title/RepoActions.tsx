import { useGitWeb } from '~/hooks/useGitWeb';
import { IconLayoutKanban } from '@tabler/icons-react';
import { TableActionButtons } from '~/components';
import { useNotifiedFetcher } from '~/hooks';
import { removeCircularReferences } from '~/utils/helpers.client';
import { ActionTypes } from '~/constants';
import LocalStorage from '~/utils/localStorage';

interface RowActionsProps {
  repo: { name: string; project_number?: number };
  org: string;
}

const RowActions = ({ repo, org: _org }: RowActionsProps) => {
  const web = useGitWeb();
  const { fetcher, notify } = useNotifiedFetcher();

  const deleteRepo = () => {
    const action = `${ActionTypes.DELETE_REPO}-${repo.name}`;

    notify(action, `Deleting ${web.terms.repo}...`);

    fetcher.submit(
      { repo: removeCircularReferences(repo), action },
      {
        method: 'post',
        action: '?/deleteRepo',
        encType: 'application/json',
      }
    );

    LocalStorage.forceRefreshRepos();
  };

  const repoUrl = web.repo(repo.name);
  const projectUrl = repo.project_number ? web.project(repo.project_number) : null;

  return (
    <TableActionButtons onView={() => window.open(repoUrl, '_blank')} onDelete={() => deleteRepo()}>
      {projectUrl && (
        // A real anchor (not RowActionButton, which always renders a div) so
        // right-click/middle-click/new-tab keep working on this external link.
        <a
          href={projectUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open Project"
          className="flex items-center gap-1 !text-gray-600 hover:!text-gray-800 dark:!text-gray-300 dark:hover:!text-gray-100 no-underline cursor-pointer"
        >
          <IconLayoutKanban size={17} />
          <span>Open Project</span>
        </a>
      )}
    </TableActionButtons>
  );
};

export default RowActions;
