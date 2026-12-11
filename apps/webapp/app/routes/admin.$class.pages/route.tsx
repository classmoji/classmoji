import { useState, useEffect } from 'react';
import { useFetcher, Link, Outlet, useSearchParams, useNavigate, useLocation } from 'react-router';
import { Table, Button, Input, Select, Switch, Tooltip } from 'antd';
import {
  IconPlus,
  IconEyeOff,
  IconLock,
  IconWorld,
  IconMenu2,
  IconSearch,
} from '@tabler/icons-react';
import {
  addClassroomAuditLog,
  assertClassroomAccess,
  assertClassroomMutationAllowed,
  type AuditMetadata,
} from '~/utils/helpers';
import { ClassmojiService } from '@classmoji/services';
import { useCallout } from '@classmoji/ui-components';
import getPrisma from '@classmoji/database';
import { TableActionButtons, RecentViewers } from '~/components';
import { LexiconLink } from '~/components/features/pages';
import { closeLivePageForDelete } from '~/utils/collab.server';
import { useGitWeb } from '~/hooks';
import { adminLoader } from './loader.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

export const loader = adminLoader;

/** A page toggle's transaction (`updatePageInClassroom` in the action). */
const PAGE_TOGGLE_TX = {
  isolationLevel: 'ReadCommitted' as const,
  maxWait: 5_000,
  timeout: 15_000,
};

export const action = async ({ request, params }: Route.ActionArgs) => {
  const { class: classSlug } = params;

  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug!,
    allowedRoles: ['OWNER', 'TEACHER'],
    resourceType: 'PAGES',
    attemptedAction: 'manage',
  });
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.pages'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const formData = await request.formData();
  const intent = formData.get('intent') as string | null;
  const pageId = formData.get('pageId') as string;
  const field = formData.get('field') as string | null;
  const value = formData.get('value') as string | null;

  // Every mutation below records an audit row AFTER the write lands, using the
  // classroom and role this request was authorized with. This mirrors the MCP
  // server's invariant (apps/mcp/src/tools/shared.ts: every mutation writes an
  // audit row) and uses the same resource_type vocabulary — 'PAGES' — so the
  // two surfaces can be queried together.
  const audit = (action: string, resourceId: string, metadata: AuditMetadata) =>
    addClassroomAuditLog({
      request,
      classroomId: classroom.id,
      userId,
      role: membership!.role,
      action,
      resourceType: 'PAGES',
      resourceId,
      metadata,
    });

  /**
   * Apply an update to a page OF THE CLASSROOM THIS REQUEST WAS AUTHORIZED FOR.
   *
   * Authorization binds to the classroom in the URL, but `pageId` arrives in the
   * form body, so the two are tied together in the query itself: the update is
   * bound to `{ id, classroom_id }` and only counts when it matched exactly one
   * row. Same pattern as the sibling slides route's `updateSlideInClassroom`.
   * It is also what makes the audit row truthful — a row naming the authorized
   * classroom must describe a write that landed in that classroom.
   *
   * Whether it CHANGED anything is read under the page row's lock in the
   * write's own transaction: the stored flags the write replaces, compared
   * with what it writes. A page already in that state answers 'unchanged'
   * (no audit row), one not in this classroom 'not_found'. FOR NO KEY UPDATE,
   * the lock the UPDATE takes: it waits for another write of the page, not for
   * an open insert of a row that references it (a comment, a section tick).
   * Read committed, up to 5 s for a pooled connection and 15 s in all, the
   * house values (GRADE_TX in @classmoji/services).
   */
  const updatePageInClassroom = async (
    data: Record<string, boolean>
  ): Promise<'changed' | 'unchanged' | 'not_found'> =>
    getPrisma().$transaction(async tx => {
      await tx.$queryRaw`
        SELECT id FROM pages
        WHERE id = ${pageId} AND classroom_id = ${classroom.id} FOR NO KEY UPDATE`;
      const before = await tx.page.findFirst({
        where: { id: pageId, classroom_id: classroom.id },
        select: { is_draft: true, is_public: true, show_in_student_menu: true },
      });
      const { count } = await tx.page.updateMany({
        where: { id: pageId, classroom_id: classroom.id },
        data,
      });
      if (count !== 1 || !before) return 'not_found';
      return Object.entries(data).some(
        ([field, value]) => before[field as keyof typeof before] !== value
      )
        ? 'changed'
        : 'unchanged';
    }, PAGE_TOGGLE_TX);

  // Handle delete action
  if (intent === 'delete') {
    // deletePage() resolves the page by id alone, so the classroom is proved
    // here before it is called.
    const page = await ClassmojiService.page.findById(pageId, { includeClassroom: false });
    if (!page || page.classroom_id !== classroom.id) {
      return { error: 'Page not found' };
    }

    // A live-edited page's room is closed first: the collab server saves what
    // it holds and disconnects its editors before the page goes. If that
    // cannot happen (collab unreachable) the delete waits — same rule as the
    // pages app. The gate's classroom is the page's (checked just above).
    const closed = await closeLivePageForDelete({ pageId, classroom });
    if (!closed.ok) {
      return { error: 'This page could not be deleted right now. Try again.' };
    }

    await ClassmojiService.page.deletePage(pageId);
    await audit('DELETE', pageId, { tool: 'web:pages.delete', title: page.title });
    return { success: true, intent: 'delete' };
  }

  // Handle status changes (combines is_draft and is_public)
  // Using prisma directly to avoid cached service issues with new schema fields
  if (field === 'status') {
    let is_draft = false;
    let is_public = false;

    if (value === 'draft') {
      is_draft = true;
      is_public = false;
    } else if (value === 'private') {
      is_draft = false;
      is_public = false;
    } else if (value === 'public') {
      is_draft = false;
      is_public = true;
    }

    const outcome = await updatePageInClassroom({ is_draft, is_public });
    if (outcome === 'not_found') return { error: 'Page not found' };
    // A status the page already had changed nothing: no row.
    if (outcome === 'changed') {
      await audit('UPDATE', pageId, {
        tool: 'web:pages.status',
        field: 'status',
        value,
        is_draft,
        is_public,
      });
    }
    return { success: true };
  }

  // Handle boolean toggles (show_in_student_menu)
  if (field === 'show_in_student_menu') {
    const show_in_student_menu = value === 'true';
    const outcome = await updatePageInClassroom({ show_in_student_menu });
    if (outcome === 'not_found') return { error: 'Page not found' };
    if (outcome === 'changed') {
      await audit('UPDATE', pageId, {
        tool: 'web:pages.show_in_student_menu',
        field: 'show_in_student_menu',
        value: show_in_student_menu,
      });
    }
    return { success: true };
  }

  return { error: 'Invalid action' };
};

// Helper to compute status from is_draft and is_public
interface PageRecord {
  id: string;
  title: string;
  is_draft: boolean;
  is_public: boolean;
  show_in_student_menu: boolean;
  updated_at: string;
  links?: Array<{ repository?: { title: string } | null; [key: string]: unknown }>;
  [key: string]: unknown;
}

// `updated_at` arrives as a Date or an ISO string depending on the serializer;
// either way this is its sort key.
function updatedTime(page: { updated_at: string | Date }) {
  return new Date(page.updated_at).getTime();
}

function getPageStatus(page: PageRecord) {
  if (page.is_draft) return 'draft';
  if (page.is_public) return 'public';
  return 'private';
}

export default function AdminPages({ loaderData }: Route.ComponentProps) {
  const { classSlug, pages, pageViewers, hasLexicon, pagesUrl } = loaderData;
  const fetcher = useFetcher();
  const [searchParams, setSearchParams] = useSearchParams();
  const [searchText, setSearchText] = useState('');
  const navigate = useNavigate();
  const callout = useCallout();
  const web = useGitWeb();
  // This route is served under more than one prefix (/admin and /teacher — both
  // tiers the loader and action already allow), so links are built from the
  // prefix the user actually arrived on rather than a hardcoded '/admin'.
  const rolePrefix = useLocation().pathname.split('/')[1];
  // The assistant section serves this same list read-only: they open a page to
  // read it, but its status, menu visibility, creation and deletion belong to
  // the people who own the class. /admin and /teacher are gated in the loader,
  // so being under one of them is the permission.
  const canEdit = rolePrefix === 'admin' || rolePrefix === 'teacher';

  // Show toast notification after delete (from redirect)
  useEffect(() => {
    if (searchParams.get('deleted') === 'true') {
      callout.show({ variant: 'success', title: 'Page deleted successfully!' });
      // Remove the query param to prevent showing toast on refresh
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  // Show success/error callout when delete completes
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data) {
      if (fetcher.data.intent === 'delete' && fetcher.data.success) {
        callout.show({
          variant: 'success',
          title: 'Page deleted successfully!',
          autoDismissMs: 3000,
        });
      } else if (fetcher.data.error) {
        callout.show({
          variant: 'error',
          title: fetcher.data.error || 'Failed to delete page',
          autoDismissMs: 3000,
        });
      }
    }
  }, [fetcher.state, fetcher.data]);

  // Helper to get first linked repository title
  const getLinkedRepositoryTitle = (page: PageRecord) => {
    const moduleLink = page.links?.find(
      (link: { repository?: { title: string } | null }) => link.repository
    );
    return moduleLink?.repository?.title || null;
  };

  // Handle field updates (for inline editing)
  const updatePageField = (pageId: string, field: string, value: string | boolean) => {
    fetcher.submit({ pageId, field, value: String(value) }, { method: 'post' });
  };

  const filteredPages = pages
    .filter(page => {
      const repositoryTitle = getLinkedRepositoryTitle(page as unknown as PageRecord);
      const matchesSearch =
        page.title.toLowerCase().includes(searchText.toLowerCase()) ||
        (repositoryTitle && repositoryTitle.toLowerCase().includes(searchText.toLowerCase()));

      return matchesSearch;
    })
    // Most recently updated first. The Updated column's default sort says the
    // same; this is the order the table falls back to when no column is sorted.
    .sort((a, b) => updatedTime(b) - updatedTime(a));

  const columns = [
    {
      title: 'Title',
      dataIndex: 'title',
      key: 'title',
      width: 300,
      sorter: (a: PageRecord, b: PageRecord) => a.title.localeCompare(b.title),
      render: (title: string, record: PageRecord) => (
        <Link
          to={`/${rolePrefix}/${classSlug}/pages/${record.id}`}
          className="font-medium !text-gray-600 dark:!text-gray-100 hover:!text-gray-900 dark:hover:!text-white"
        >
          {title}
        </Link>
      ),
    },
    {
      title: 'Viewers',
      key: 'viewers',
      width: 120,
      render: (_: unknown, record: PageRecord) => {
        const rawData = pageViewers[`pages/${record.id}`] || { viewers: [], totalCount: 0 };
        const viewerData =
          'viewers' in rawData ? rawData : { viewers: rawData, totalCount: rawData.length };
        return (
          <RecentViewers
            viewers={viewerData.viewers}
            totalCount={viewerData.totalCount}
            groupByRole
          />
        );
      },
    },
    {
      title: 'Status',
      key: 'status',
      width: 130,
      render: (_: unknown, record: PageRecord) => {
        const status = getPageStatus(record);
        if (!canEdit) {
          const meta = {
            draft: { icon: <IconEyeOff size={14} />, label: 'Draft' },
            private: { icon: <IconLock size={14} />, label: 'Private' },
            public: { icon: <IconWorld size={14} />, label: 'Public' },
          }[status] ?? { icon: null, label: status };
          return (
            <span className="inline-flex items-center gap-1 text-sm text-ink-2">
              {meta.icon}
              {meta.label}
            </span>
          );
        }
        return (
          <Select
            value={status}
            size="small"
            style={{ width: 110 }}
            onChange={value => updatePageField(record.id, 'status', value)}
            options={[
              {
                value: 'draft',
                label: (
                  <span className="flex items-center gap-1">
                    <IconEyeOff size={14} /> Draft
                  </span>
                ),
              },
              {
                value: 'private',
                label: (
                  <span className="flex items-center gap-1">
                    <IconLock size={14} /> Private
                  </span>
                ),
              },
              {
                value: 'public',
                label: (
                  <span className="flex items-center gap-1">
                    <IconWorld size={14} /> Public
                  </span>
                ),
              },
            ]}
          />
        );
      },
    },
    {
      title: (
        <Tooltip title="Show this page in the student navigation menu">
          <span className="flex items-center gap-1 cursor-help">
            <IconMenu2 size={14} />
            Menu
          </span>
        </Tooltip>
      ),
      key: 'show_in_student_menu',
      width: 80,
      align: 'center',
      render: (_: unknown, record: PageRecord) =>
        canEdit ? (
          <Switch
            size="small"
            checked={record.show_in_student_menu}
            onChange={checked => updatePageField(record.id, 'show_in_student_menu', checked)}
          />
        ) : (
          <span className="text-sm text-ink-3">{record.show_in_student_menu ? 'Yes' : 'No'}</span>
        ),
    },
    {
      title: 'Updated',
      dataIndex: 'updated_at',
      key: 'updated_at',
      width: 180,
      sorter: (a: PageRecord, b: PageRecord) => updatedTime(a) - updatedTime(b),
      defaultSortOrder: 'descend',
      sortDirections: ['descend', 'ascend', 'descend'],
      render: (date: string) => new Date(date).toLocaleString(),
    },
    {
      title: 'Actions',
      key: 'actions',
      width: 200,
      render: (_: unknown, record: PageRecord) =>
        canEdit ? (
          <TableActionButtons
            onEdit={() => {
              navigate(`/${rolePrefix}/${classSlug}/pages/${record.id}`);
            }}
            onDelete={() =>
              fetcher.submit({ intent: 'delete', pageId: record.id }, { method: 'post' })
            }
            deleteConfirmTitle="Delete page?"
            deleteConfirmDescription={`This will delete the page record. The content in ${web.label} will remain.`}
          />
        ) : (
          <button
            type="button"
            onClick={() => navigate(`/${rolePrefix}/${classSlug}/pages/${record.id}`)}
            className="text-sm font-medium text-ink-2! hover:text-ink-1! hover:underline underline-offset-2"
          >
            View
          </button>
        ),
    },
  ];

  return (
    <div className="min-h-full">
      <Outlet />

      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <h1 className="text-lg font-semibold text-ink-1">Pages</h1>
        <div className="flex items-center gap-2">
          {hasLexicon && classSlug ? (
            <LexiconLink
              pagesUrl={pagesUrl}
              classSlug={classSlug}
              // The assistant view reads the class as an assistant, as its
              // pages open; /admin and /teacher read it as themselves.
              roleCeiling={rolePrefix === 'assistant' ? 'ASSISTANT' : undefined}
            />
          ) : null}
          <Input
            prefix={<IconSearch size={16} />}
            placeholder="Search page..."
            value={searchText}
            onChange={e => setSearchText(e.target.value)}
            style={{ width: 260 }}
          />
          {canEdit && (
            <Link to={`/${rolePrefix}/${classSlug}/pages/new`} data-tour="pages-new">
              <Button type="primary" icon={<IconPlus size={16} />}>
                New Page
              </Button>
            </Link>
          )}
        </div>
      </div>

      <div className="rounded-2xl overflow-hidden bg-panel ring-1 ring-line min-h-[calc(100vh-10rem)] p-5 sm:p-6">
        <Table
          columns={columns as Parameters<typeof Table>[0]['columns']}
          dataSource={filteredPages}
          rowKey="id"
          rowHoverable={false}
          size="middle"
          scroll={{ x: 'max-content' }}
          pagination={{
            defaultPageSize: filteredPages.length || 25,
            showSizeChanger: false,
            showTotal: (total, range) => `${range[0]}-${range[1]} of ${total} pages`,
          }}
          locale={{
            emptyText: searchText ? (
              <div className="text-center py-12 text-gray-500">
                <div className="font-medium">No pages found matching &quot;{searchText}&quot;</div>
                <div className="text-sm">Try adjusting your search terms</div>
              </div>
            ) : (
              <div className="text-center py-12 text-gray-500">
                <div className="font-medium">No pages created yet</div>
                <div className="text-sm">Create your first page to get started!</div>
              </div>
            ),
          }}
        />
      </div>
    </div>
  );
}
