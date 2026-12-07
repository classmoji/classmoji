import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';

/**
 * The disclosure of a tree table (antd Table with children rows): a chevron,
 * not antd's plus/minus box, the same disclosure the module cards use. Leaf
 * rows keep the spacer so names stay aligned. antd 6 takes it as
 * `components={{ ExpandIcon: TreeExpandIcon }}`; its label names the row.
 */
const TreeExpandIcon = ({
  expanded,
  expandable,
  onClick,
  record,
}: {
  expanded: boolean;
  expandable: boolean;
  onClick: React.MouseEventHandler<HTMLElement>;
  record?: { name?: string };
}) =>
  expandable ? (
    <button
      type="button"
      aria-expanded={expanded}
      aria-label={`${expanded ? 'Collapse' : 'Expand'} ${record?.name ?? ''}`}
      onClick={e => {
        e.stopPropagation();
        onClick(e);
      }}
      className="float-left mr-2 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded align-middle text-ink-3 transition-colors hover:bg-stone-100 hover:text-ink-1 dark:hover:bg-neutral-800"
    >
      {expanded ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
    </button>
  ) : (
    <span className="float-left mr-2 inline-block h-5 w-5 shrink-0" />
  );

export default TreeExpandIcon;
