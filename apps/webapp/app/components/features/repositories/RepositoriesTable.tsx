import { useMemo, useState } from 'react';
import { Table, Tooltip } from 'antd';
import { useLocation, useNavigate, useParams } from 'react-router';
import { titleToIdentifier } from '@classmoji/utils';
import { Pill } from '@classmoji/ui-components';
import type { MenuProps } from 'antd';
import {
  IconFileText,
  IconGitPullRequest,
  IconRobot,
  IconUsersGroup,
  IconFolder,
  IconLoader2,
  IconTrash,
  IconRefresh,
  IconSend,
} from '@tabler/icons-react';

import { useRepositoryActions } from './useRepositoryActions';
import { useGitWeb } from '~/hooks/useGitWeb';
import AssignmentFormModal from '~/components/features/assignments/AssignmentFormModal';
import RepositoryFormDrawer from './RepositoryFormDrawer';
import type { AssignmentRowData } from '~/components/features/assignments/AssignmentsTable';
import { withNavFrom } from '~/utils/navFrom';
import TreeExpandIcon from '~/components/ui/tables/TreeExpandIcon';
import { useProportionalTable } from '~/hooks';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';
import RowActionButton from '~/components/ui/buttons/RowActionButton';
import IconMore from '~/components/ui/buttons/IconMore';
import { spendMenuKey } from '@classmoji/ui-components/menu-key';
import MenuDropdown from '~/components/ui/buttons/MenuDropdown';
import RowTitleLink from '~/components/ui/links/RowTitleLink';

// An Assignment belongs to a Repository (origin schema: Assignment.repository_id).
interface AssignmentRow {
  id: string;
  title: string;
  /** REPO assignments: ISSUE (close an issue) or REPO (a push submits). */
  submission_mode?: string;
  weight: number;
  is_extra_credit?: boolean;
  is_published: boolean;
}

// A repository: the GitHub template students are provisioned from, with the
// assignments that submit through it. The list route fetches these via
// ClassmojiService.repository.findByClassroomSlug, which includes `assignments`.
interface RepositoryRow {
  id: string;
  title: string;
  /** The identifier student repos are actually cut under, set once at creation. */
  slug?: string | null;
  type: string;
  team_formation_mode?: string | null;
  is_published: boolean;
  assignments?: AssignmentRow[];
}

interface TreeNode {
  key: string;
  kind: 'repository' | 'assignment';
  name: string;
  repositoryTitle: string;
  repositoryType?: string;
  teamFormationMode?: string | null;
  weight?: number;
  is_published?: boolean;
  is_extra_credit?: boolean;
  repository?: RepositoryRow;
  assignment?: AssignmentRow;
  /** Say push or issue on this row, because its folder carries both. */
  showMode?: boolean;
  /**
   * The repository's one assignment, folded into its row: a push assignment
   * alone in its repository has nothing to show apart from it.
   */
  folded?: AssignmentRow;
  children?: TreeNode[];
}

interface RepositoriesTableProps {
  repositories: RepositoryRow[];
  /**
   * Route whose action handles publish/sync/unpublish/delete. Defaults to the
   * current route (the repositories list); the module page passes
   * `/admin/:class/repos` so the same action serves it.
   */
  actionBase?: string;
  /** Render without the floating card, for use inside another panel. */
  bare?: boolean;
  /**
   * False for a viewer who may read the repositories but not change them (an
   * ASSISTANT). The table keeps the owner's layout and the View link, and drops
   * everything that writes: Edit, Publish/Sync and the overflow menu that holds
   * Autograde, Update student repositories and Delete.
   */
  canEdit?: boolean;
  /**
   * Context for editing an assignment in place. Without it, Edit on an
   * assignment row falls back to opening the editor on the assignment's page.
   */
  editor?: {
    assignments: AssignmentRowData[];
    modules: Array<{ id: string; title: string }>;
    quizzes: Array<{ id: string; name: string; status: string }>;
    forms: Array<{ id: string; title: string; status: string }>;
    pages?: Array<{ id: string; title: string | null }>;
    slides?: Array<{ id: string; title: string | null }>;
  };
}

const prettyType = (type?: string) => (type ? type.charAt(0) + type.slice(1).toLowerCase() : '');

type RepositoriesColumnKey = 'name' | 'type' | 'weight' | 'status' | 'actions';

/** Weighted proportional to each column's own min (below), at a consistent
 * ~1:100 scale, so every column's min/weight ratio is equal and the table's
 * floor (`proportionalTableMinWidth`) comes out to exactly the sum of the
 * mins — the lowest it can possibly be. Name carries the most weight of
 * all, by a wide margin: a repository's row can stack its own title with
 * several pills (Push, Issue, Extra credit, No assignment), unlike any
 * other column here. */
const REPOSITORIES_COLUMN_WEIGHTS: Record<RepositoriesColumnKey, number> = {
  name: 2.8,
  type: 1.7,
  weight: 1.0,
  status: 1.1,
  actions: 2.0,
};
/** Each column's realistic minimum pixel width, below which the table
 * switches to a real horizontal scroll (no column stays pinned — see the
 * `--no-sticky` modifier in global.css). */
const REPOSITORIES_COLUMN_MINS: Record<RepositoriesColumnKey, number> = {
  name: 280,
  // "Group · instructor teams", the longest real value.
  type: 170,
  weight: 100,
  status: 110,
  // Edit + Sync/Publish + the overflow menu, all inline.
  actions: 200,
};

const RepositoriesTable = ({
  repositories,
  actionBase = '',
  bare = false,
  canEdit = true,
  editor,
}: RepositoriesTableProps) => {
  // Controlled expansion so the folder icon can react to expanded state.
  // Publish / sync / unpublish / delete + navigation, shared with the module
  // cards so the two surfaces cannot drift.
  const { class: classSlug } = useParams();
  const navigate = useNavigate();
  const web = useGitWeb();
  const { terms } = web;
  // Stay in the section the viewer is already in: an assistant following a link
  // into /admin would only meet a loader that refuses them.
  const rolePrefix = useLocation().pathname.split('/')[1] || 'admin';
  const [editingAssignment, setEditingAssignment] = useState<AssignmentRowData | null>(null);

  // The Actions column has nothing in it for a read-only viewer — left out
  // of `activeKeys` entirely rather than rendered empty, so that width goes
  // back to the other columns. No sticky column: Name's own row already
  // carries the expand chevron and isn't worth pinning on its own.
  const activeRepositoriesColumnKeys: RepositoriesColumnKey[] = canEdit
    ? ['name', 'type', 'weight', 'status', 'actions']
    : ['name', 'type', 'weight', 'status'];
  const { columnWidths, containerProps } = useProportionalTable({
    weights: REPOSITORIES_COLUMN_WEIGHTS,
    mins: REPOSITORIES_COLUMN_MINS,
    activeKeys: activeRepositoriesColumnKeys,
  });
  const editAssignment = (id: string) => {
    const row = editor?.assignments.find(a => a.id === id) ?? null;
    if (row) setEditingAssignment(row);
    else navigate(withNavFrom(`/${rolePrefix}/${classSlug}/assignments/${id}?edit=1`, 'repos'));
  };
  const {
    editRepository,
    editingRepositoryTitle,
    closeRepositoryForm,
    updateRepositories,
    autograde,
    calculateContributions,
    confirmPublish,
    confirmSync,
    confirmDelete,
    pending,
  } = useRepositoryActions(actionBase);

  // The primary action (Publish / Sync) is surfaced as an inline button; the
  // overflow menu holds everything else about the repo. There is no detail
  // page any more: grading happens on each assignment's own page.
  const repoMenuItems = (r: RepositoryRow, folded?: AssignmentRow): MenuProps['items'] => [
    // The folded assignment's own editor: weight, deadline, module.
    ...(folded
      ? [{ key: 'edit-assignment', label: 'Edit assignment', icon: <IconFileText size={15} /> }]
      : []),
    ...(r.is_published
      ? [
          { key: 'autograde', label: 'Autograde', icon: <IconRobot size={15} /> },
          {
            key: 'update',
            label: `Update student ${web.terms.repos}`,
            icon: <IconGitPullRequest size={15} />,
          },
          ...(r.type === 'GROUP'
            ? [
                {
                  key: 'contributions',
                  label: 'Calculate contributions',
                  icon: <IconUsersGroup size={15} />,
                },
              ]
            : []),
        ]
      : []),
    { type: 'divider' as const },
    { key: 'delete', label: 'Delete', danger: true, icon: <IconTrash size={15} /> },
  ];

  const onRepoMenuClick = (r: RepositoryRow, key: string, folded?: AssignmentRow) => {
    switch (key) {
      case 'edit-assignment':
        return folded && editAssignment(folded.id);
      case 'autograde':
        return autograde(r);
      case 'update':
        return updateRepositories(r);
      case 'contributions':
        return calculateContributions(r);
      case 'delete':
        return confirmDelete(r.id);
    }
  };

  // ---- a folder per repository, a file per assignment inside it ---------
  // The repository is the template students are cut from; the assignments that
  // submit through it are the work handed out inside that copy. Several
  // assignments may share one repository, and each carries its own weight and
  // publish state, so each gets a row rather than hiding in a menu.
  const treeData: TreeNode[] = useMemo(
    () =>
      repositories.map(r => {
        const assignments = r.assignments ?? [];
        // A repository is normally all push or all issue. When it carries both,
        // each child says which it is, since the folder cannot.
        const mixedModes =
          assignments.some(a => a.submission_mode === 'REPO') &&
          assignments.some(a => a.submission_mode !== 'REPO');
        // One push assignment: no issue to list under the folder, so the
        // child row would only repeat the repository. Its weight shows on the
        // folder and it is edited from the menu.
        const folded =
          assignments.length === 1 && assignments[0].submission_mode === 'REPO'
            ? assignments[0]
            : undefined;
        return {
          key: `repository-${r.id}`,
          kind: 'repository' as const,
          // What Github actually sees: every student repo is `<this>-<login>`.
          // The slug is frozen at creation, so it can drift from a renamed title.
          name: r.slug || titleToIdentifier(r.title),
          repositoryTitle: r.title,
          repositoryType: r.type,
          teamFormationMode: r.team_formation_mode ?? null,
          is_published: r.is_published,
          repository: r,
          folded,
          weight: folded?.weight,
          is_extra_credit: folded?.is_extra_credit,
          children:
            assignments.length && !folded
              ? assignments.map(a => ({
                  key: `assignment-${a.id}`,
                  kind: 'assignment' as const,
                  name: a.title,
                  repositoryTitle: r.title,
                  // The folder's type applies to everything inside it.
                  repositoryType: r.type,
                  teamFormationMode: r.team_formation_mode ?? null,
                  weight: a.weight,
                  is_published: a.is_published,
                  is_extra_credit: a.is_extra_credit,
                  showMode: mixedModes,
                  assignment: a,
                }))
              : undefined,
        };
      }),
    [repositories]
  );

  // Folders open by default, the way the page reads best; what the user
  // collapses stays collapsed, and a repository added later still arrives open.
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const expandedRowKeys = treeData
    .filter(node => node.children?.length && !collapsed.has(node.key))
    .map(node => node.key);

  // Sits beside the expand chevron (or its spacer, 1.25rem + 0.5rem margin) and
  // wraps its tags there; a wider block would drop below the spacer, unindented.
  const NAME_CELL =
    'inline-flex max-w-[calc(100%-1.75rem)] flex-wrap items-center gap-x-2 gap-y-1 align-middle';

  const columns = [
    {
      title: terms.Repo,
      dataIndex: 'name',
      key: 'name',
      width: columnWidths.name,
      // No `sorter`: on this table it made the WHOLE column (every row, not
      // just the header) hit-test as the header's sort control — this
      // column's own Name link stopped being clickable at all. Confirmed
      // live: removing just this one prop is what fixes it, on this table
      // only (no other ported table combines a sorter with tree/expandable
      // rows and a single unified header+body <table>, the architecture
      // this table's own proportional-width system needs in place of
      // antd's `scroll.x`, which used to keep header and body as two
      // separate tables that could never overlap like this).
      render: (_: unknown, record: TreeNode) => {
        if (record.kind === 'assignment') {
          const a = record.assignment!;
          return (
            <span className={NAME_CELL}>
              <IconFileText size={16} className="text-ink-3 shrink-0" />
              <span className="text-ink-1">{record.name}</span>
              {record.showMode && (
                <Pill hue={a.submission_mode === 'REPO' ? 'indigo' : 'orchid'}>
                  {a.submission_mode === 'REPO' ? 'Push' : terms.Issue}
                </Pill>
              )}
              {record.is_extra_credit && <Pill hue="mint">Extra credit</Pill>}
            </span>
          );
        }

        const r = record.repository!;
        // Issues opened in this repository, each its own assignment.
        const issues = (r.assignments ?? []).filter(a => a.submission_mode !== 'REPO');
        // How students submit here. A repository is normally one or the other;
        // both tags show if it somehow carries a mix.
        const hasPush = (r.assignments ?? []).some(a => a.submission_mode === 'REPO');
        return (
          <span className={NAME_CELL}>
            <IconFolder size={18} className="text-ink-3 shrink-0" />
            <RowTitleLink
              onClick={() =>
                navigate(`/${rolePrefix}/${classSlug}/repos/${encodeURIComponent(r.title)}`)
              }
              className="font-semibold"
            >
              {record.name}
            </RowTitleLink>
            {hasPush && <Pill hue="indigo">Push</Pill>}
            {record.folded?.is_extra_credit && <Pill hue="mint">Extra credit</Pill>}
            {issues.length > 0 && <Pill hue="orchid">{terms.Issue}</Pill>}
            {/* Handed out on its own, it reaches students only through their
                Repositories page: no module, deadline or grade. */}
            {(r.assignments ?? []).length === 0 && (
              <Tooltip
                title={`Students only find this under ${terms.Repos}. Add it to an assignment in a module to give it a deadline, a grade and a place in their modules.`}
              >
                <Pill hue="neutral">No assignment</Pill>
              </Tooltip>
            )}
          </span>
        );
      },
    },
    {
      title: 'Type',
      key: 'type',
      width: columnWidths.type,
      render: (_: unknown, record: TreeNode) => (
        <span className="text-ink-2 whitespace-nowrap">
          {prettyType(record.repositoryType)}
          {record.repositoryType === 'GROUP' && (
            <span className="text-ink-3">
              {' '}
              · {record.teamFormationMode === 'SELF_FORMED' ? 'self-formed' : 'instructor teams'}
            </span>
          )}
        </span>
      ),
    },
    {
      title: 'Weight (%)',
      key: 'weight',
      width: columnWidths.weight,
      // A repository has no weight of its own; the assignments that submit
      // through it carry the whole grade.
      render: (_: unknown, record: TreeNode) =>
        record.kind === 'assignment' || record.folded ? (
          <span className="text-ink-2 tabular-nums">{record.weight} %</span>
        ) : null,
    },
    {
      title: 'Status',
      key: 'status',
      width: columnWidths.status,
      render: (_: unknown, record: TreeNode) => (
        <Pill hue={record.is_published ? 'mint' : 'honey'}>
          {record.is_published ? 'Published' : 'Draft'}
        </Pill>
      ),
    },
    // Every control here writes, so a read-only viewer gets no column at all
    // (its width goes back to the rest) rather than one that renders empty.
    ...(canEdit
      ? [
          {
            title: 'Actions',
            key: 'actions',
            width: columnWidths.actions,
            render: (_: unknown, record: TreeNode) => {
              if (record.kind === 'repository') {
                const r = record.repository!;
                return (
                  // The repository's own page (one roster row per student repo, a
                  // column group per assignment) is this row's Name cell's own
                  // click target now, not a View action here.
                  <TableActionButtons onEdit={() => editRepository(r)}>
                    {pending?.id === r.id ? (
                      // The job outlives the request, so the row stays busy until the
                      // background batch reports back.
                      <span className="inline-flex items-center gap-1.5 text-sm text-ink-3">
                        <IconLoader2 size={14} className="animate-spin" />
                        {pending.label}
                      </span>
                    ) : r.is_published ? (
                      <RowActionButton
                        icon={IconRefresh}
                        label="Sync"
                        onClick={() => confirmSync(r.id)}
                      />
                    ) : (
                      <RowActionButton
                        icon={IconSend}
                        label="Publish"
                        onClick={() => confirmPublish(r.id)}
                      />
                    )}
                    {/* An overflow kebab is an accepted alternative to inline
                        TableActionButtons/RowActionButton children when a row has
                        many conditional, role-gated actions — not drift to flatten. */}
                    <MenuDropdown
                      trigger={['click']}
                      placement="bottomRight"
                      menu={{
                        items: repoMenuItems(r, record.folded),
                        onClick: spendMenuKey(({ key, domEvent }) => {
                          domEvent.stopPropagation();
                          onRepoMenuClick(r, key, record.folded);
                        }),
                      }}
                    >
                      <IconMore label="More actions" size={18} />
                    </MenuDropdown>
                  </TableActionButtons>
                );
              }

              // An assignment row has no action of its own here.
              return null;
            },
          },
        ]
      : []),
  ];

  return (
    <div
      className={
        bare
          ? ''
          : 'rounded-2xl overflow-hidden bg-panel ring-1 ring-line min-h-[calc(100vh-10rem)] p-5 sm:p-6'
      }
    >
      <div
        {...containerProps}
        className={`${containerProps.className} cm-proportional-table--no-sticky`}
      >
        <Table
          columns={columns}
          dataSource={treeData}
          rowKey="key"
          rowHoverable={false}
          size="middle"
          tableLayout="fixed"
          components={{ ExpandIcon: TreeExpandIcon }}
          expandable={{
            expandedRowKeys,
            onExpand: (expanded, record) =>
              setCollapsed(prev => {
                const next = new Set(prev);
                if (expanded) next.delete(record.key);
                else next.add(record.key);
                return next;
              }),
          }}
          pagination={{
            pageSize: 25,
            showSizeChanger: true,
            showTotal: (total, range) => `${range[0]}-${range[1]} of ${total} ${terms.repos}`,
          }}
          locale={{
            emptyText: (
              <div className="text-center py-12 text-ink-3">
                <div className="font-medium">No {terms.repos} created yet</div>
                <div className="text-sm">Create your first {terms.repo} to get started!</div>
              </div>
            ),
          }}
        />
      </div>
      {editor && (
        <AssignmentFormModal
          open={editingAssignment !== null}
          onClose={() => setEditingAssignment(null)}
          classSlug={classSlug!}
          modules={editor.modules}
          repositories={repositories.map(r => ({
            id: r.id,
            title: r.title,
            slug: r.slug,
            type: r.type,
            is_published: r.is_published,
          }))}
          forms={editor.forms}
          pages={editor.pages}
          slides={editor.slides}
          boundFormIds={
            new Set(editor.assignments.map(a => a.form?.id).filter(Boolean) as string[])
          }
          assignment={editingAssignment}
        />
      )}
      <RepositoryFormDrawer
        open={editingRepositoryTitle !== null}
        onClose={closeRepositoryForm}
        classSlug={classSlug!}
        repositoryTitle={editingRepositoryTitle}
      />
    </div>
  );
};

export default RepositoriesTable;
