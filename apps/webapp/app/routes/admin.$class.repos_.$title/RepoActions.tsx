import { Tooltip } from 'antd';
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
    <TableActionButtons
      onView={() => window.open(repoUrl, '_blank')}
      onDelete={() => deleteRepo()}
      hideViewText
      hideDeleteText
    >
      {projectUrl && (
        <Tooltip title="Open Project">
          <a
            href={projectUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open Project"
            className="btn btn-ghost btn-sm no-underline !px-1.5"
          >
            <IconLayoutKanban size={16} />
          </a>
        </Tooltip>
      )}
    </TableActionButtons>
  );
};

export default RowActions;
