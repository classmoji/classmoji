import { useState, useEffect } from 'react';
import { useFetcher, Link, Outlet, useSearchParams, useLocation } from 'react-router';
import { Table, Select } from 'antd';
import dayjs from 'dayjs';
import { IconPlus, IconEyeOff, IconLock, IconWorld } from '@tabler/icons-react';
import {
  addClassroomAuditLog,
  assertClassroomAccess,
  assertClassroomMutationAllowed,
  type AuditMetadata,
} from '~/utils/helpers';
import { ClassmojiService } from '@classmoji/services';
import { useCallout, Button } from '@classmoji/ui-components';
import getPrisma from '@classmoji/database';
import { TableActionButtons, RecentViewers, RowTitleLink, PageTitle } from '~/components';
import { LexiconLink } from '~/components/features/pages';
import SearchInput from '~/components/ui/inputs/SearchInput';
import { closeLivePageForDelete } from '~/utils/collab.server';
import { useGitWeb, useProportionalTable } from '~/hooks';
import { pickActiveColumns } from '~/utils/proportionalColumns';
import { adminLoader } from './loader.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

export const loader = adminLoader;

/** A page status change's transaction (`updatePageInClassroom` in the action). */
const PAGE_STATUS_TX = {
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
        select: { is_draft: true, is_public: true },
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
    }, PAGE_STATUS_TX);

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

  return { error: 'Invalid action' };
};

// Helper to compute status from is_draft and is_public
interface PageRecord {
  id: string;
  title: string;
  is_draft: boolean;
  is_public: boolean;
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

type PagesColumnKey = 'title' | 'viewers' | 'status' | 'updated_at' | 'actions';

/** Weighted proportional to each column's own min (below), at a consistent
 * ~1:100 scale, so every column's min/weight ratio is equal and the table's
 * floor (`proportionalTableMinWidth`) comes out to exactly the sum of the
 * mins — the lowest it can possibly be. */
const PAGES_COLUMN_WEIGHTS: Record<PagesColumnKey, number> = {
  title: 2.0,
  viewers: 1.3,
  status: 1.3,
  updated_at: 1.7,
  actions: 1.1,
};
/** Each column's realistic minimum pixel width, below which the table
 * switches to a real horizontal scroll with Title (the sticky column)
 * pinned in view. */
const PAGES_COLUMN_MINS: Record<PagesColumnKey, number> = {
  title: 200,
  viewers: 130,
  status: 130,
  // "Sat Dec 12, 4:30 PM", the longest real value.
  updated_at: 170,
  // Delete, the one action here.
  actions: 110,
};

export default function AdminPages({ loaderData }: Route.ComponentProps) {
  const { classSlug, pages, pageViewers, hasLexicon, pagesUrl } = loaderData;
  const fetcher = useFetcher();
  const [searchParams, setSearchParams] = useSearchParams();
  const [searchText, setSearchText] = useState('');
  const callout = useCallout();
  const web = useGitWeb();
  // This route is served under more than one prefix (/admin and /teacher — both
  // tiers the loader and action already allow), so links are built from the
  // prefix the user actually arrived on rather than a hardcoded '/admin'.
  const rolePrefix = useLocation().pathname.split('/')[1];
  // The assistant section serves this same list read-only: they open a page to
  // read it, but its status, creation and deletion belong to
  // the people who own the class. /admin and /teacher are gated in the loader,
  // so being under one of them is the permission.
  const canEdit = rolePrefix === 'admin' || rolePrefix === 'teacher';

  // The Actions column has nothing in it for a read-only viewer (the Title
  // link is already their View action) — left out of `activeKeys` entirely
  // rather than rendered empty, so that width goes back to the other columns.
  const activePagesColumnKeys: PagesColumnKey[] = canEdit
    ? ['title', 'viewers', 'status', 'updated_at', 'actions']
    : ['title', 'viewers', 'status', 'updated_at'];
  const { columnWidths, containerProps, overlayProps } = useProportionalTable({
    weights: PAGES_COLUMN_WEIGHTS,
    mins: PAGES_COLUMN_MINS,
    activeKeys: activePagesColumnKeys,
  });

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
      width: columnWidths.title,
      sorter: (a: PageRecord, b: PageRecord) => a.title.localeCompare(b.title),
      render: (title: string, record: PageRecord) => (
        <RowTitleLink
          to={`/${rolePrefix}/${classSlug}/pages/${record.id}`}
          important
          className="font-medium"
        >
          {title}
        </RowTitleLink>
      ),
    },
    {
      title: 'Viewers',
      key: 'viewers',
      width: columnWidths.viewers,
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
      width: columnWidths.status,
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
      title: 'Updated',
      dataIndex: 'updated_at',
      key: 'updated_at',
      width: columnWidths.updated_at,
      sorter: (a: PageRecord, b: PageRecord) => updatedTime(a) - updatedTime(b),
      defaultSortOrder: 'descend',
      sortDirections: ['descend', 'ascend', 'descend'],
      render: (date: string) => dayjs(date).format('ddd MMM D, h:mm A'),
    },
    {
      title: 'Actions',
      key: 'actions',
      width: columnWidths.actions,
      // No Edit: the Title column's own name is the edit link, so a
      // separate button here would just be a second door to the same place.
      render: (_: unknown, record: PageRecord) => (
        <TableActionButtons
          onDelete={() =>
            fetcher.submit({ intent: 'delete', pageId: record.id }, { method: 'post' })
          }
          deleteConfirmTitle="Delete page?"
          deleteConfirmDescription={`This will delete the page record. The content in ${web.label} will remain.`}
        />
      ),
    },
  ];

  return (
    <div className="min-h-full">
      <Outlet />

      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <PageTitle>Pages</PageTitle>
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
          <SearchInput
            query={searchText}
            setQuery={setSearchText}
            placeholder="Search page..."
            className=""
            width="260px"
          />
          {canEdit && (
            <Link to={`/${rolePrefix}/${classSlug}/pages/new`} data-tour="pages-new">
              <Button variant="primary">
                <IconPlus size={16} />
                New page
              </Button>
            </Link>
          )}
        </div>
      </div>

      <div className="rounded-2xl overflow-hidden bg-panel ring-1 ring-line min-h-[calc(100vh-10rem)] p-5 sm:p-6">
        <div {...containerProps}>
          <Table
            columns={
              pickActiveColumns(
                columns,
                activePagesColumnKeys
              ) as Parameters<typeof Table>[0]['columns']
            }
            dataSource={filteredPages}
            rowKey="id"
            rowHoverable={false}
            size="middle"
            tableLayout="fixed"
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
          <div {...overlayProps} />
        </div>
      </div>
    </div>
  );
}
