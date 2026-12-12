import { Button, Tooltip } from 'antd';
import { IconLayoutKanban } from '@tabler/icons-react';

/** The git host's project/kanban board for a repo, a small satellite icon
 * link beside the repo name itself (not a row action in the Actions column
 * — there's no room for a visible label here without crowding an already-
 * truncating cell, so this one stays icon+Tooltip-only on purpose). Renders
 * nothing when the repo has no linked project. */
const RepoProjectLink = ({ projectUrl }: { projectUrl: string | null }) => {
  if (!projectUrl) return null;
  return (
    <Tooltip title="Open Project">
      <Button
        type="text"
        size="small"
        icon={<IconLayoutKanban size={16} className="text-gray-600 dark:text-gray-300" />}
        href={projectUrl}
        target="_blank"
      />
    </Tooltip>
  );
};

export default RepoProjectLink;
