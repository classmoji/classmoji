/**
 * Unit tests for the admin pages action.
 *
 * Two properties, and they hold each other up:
 *
 * 1. Every mutation records an audit row. This surface wrote none, while the
 *    MCP page tools have always audited theirs; the rows here are shaped to
 *    match — resource_type 'PAGES', the page id, CREATE/UPDATE/DELETE — so both
 *    surfaces can be queried together. `tool` distinguishes the intents (a
 *    status change and a menu toggle on the same page).
 *
 * 2. Each write is bound to `{ id, classroom_id }` and only counts when it
 *    matched one row. Authorization binds to the classroom in the URL but
 *    `pageId` arrives in the form body, so without that the two are unrelated —
 *    and an audit row naming the authorized classroom would then be describing
 *    a write that landed somewhere else.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sameObject } from '../../../__tests__/support/sameObject.ts';

/** The request the route under test was last called with. */
let routeRequest: Request;

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  findById: vi.fn(),
  deletePage: vi.fn(),
  findByClassroomId: vi.fn(),
  getRecentViewersForPaths: vi.fn(),
  updateMany: vi.fn(),
  pageFindFirst: vi.fn(),
  queryRaw: vi.fn(),
  transactionOptions: vi.fn(),
  closeLivePageForDelete: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    page: {
      findById: (...a: unknown[]) => mocks.findById(...a),
      deletePage: (...a: unknown[]) => mocks.deletePage(...a),
      findByClassroomId: (...a: unknown[]) => mocks.findByClassroomId(...a),
    },
    resourceView: {
      getRecentViewersForPaths: (...a: unknown[]) => mocks.getRecentViewersForPaths(...a),
    },
  },
}));

vi.mock('~/utils/collab.server', () => ({
  closeLivePageForDelete: (...a: unknown[]) => mocks.closeLivePageForDelete(...a),
}));

vi.mock('@classmoji/database', () => {
  const client: Record<string, unknown> = {
    page: {
      updateMany: (...a: unknown[]) => mocks.updateMany(...a),
      findFirst: (...a: unknown[]) => mocks.pageFindFirst(...a),
    },
    $queryRaw: (...a: unknown[]) => mocks.queryRaw(...a),
  };
  // The interactive transaction hands its callback this same client.
  client.$transaction = (fn: (tx: unknown) => unknown, options?: unknown) => {
    mocks.transactionOptions(options);
    return fn(client);
  };
  return { default: () => client };
});

// The action is what is under test; the view layer only needs to import.
vi.mock('@classmoji/ui-components', () => ({ useCallout: () => ({ show: vi.fn() }) }));
vi.mock('~/components', () => ({ TableActionButtons: () => null, RecentViewers: () => null }));
vi.mock('antd', () => ({
  Table: () => null,
  Button: () => null,
  Input: () => null,
  Select: () => null,
  Switch: () => null,
  Tooltip: () => null,
}));
vi.mock('@tabler/icons-react', () => ({
  IconPlus: () => null,
  IconEyeOff: () => null,
  IconLock: () => null,
  IconWorld: () => null,
  IconMenu2: () => null,
  IconSearch: () => null,
}));
vi.mock('react-router', () => ({
  useFetcher: () => ({ submit: vi.fn() }),
  Link: () => null,
  Outlet: () => null,
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/admin/cs52-26f/pages' }),
}));

const route = await import('../route.tsx');

const CLASS_SLUG = 'cs52-26f';
const CLASSROOM = { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE' };
const OWN_PAGE = 'page-in-this-classroom';
const FOREIGN_PAGE = 'page-in-another-classroom';

const actionArgs = (body: Record<string, string>) => {
  const formData = new FormData();
  for (const [key, value] of Object.entries(body)) formData.append(key, value);
  return {
    params: { class: CLASS_SLUG },
    request: (routeRequest = new Request(`http://localhost/admin/${CLASS_SLUG}/pages`, {
      method: 'POST',
      body: formData,
    })),
  } as unknown as Parameters<typeof route.action>[0];
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.assertClassroomAccess.mockResolvedValue({
    userId: 'owner-1',
    classroom: CLASSROOM,
    membership: { id: 'm-1', role: 'OWNER' },
  });
  mocks.findById.mockResolvedValue({
    id: OWN_PAGE,
    classroom_id: 'class-1',
    title: 'Syllabus',
  });
  mocks.deletePage.mockResolvedValue({ success: true });
  mocks.updateMany.mockResolvedValue({ count: 1 });
  // The stored flags the write replaces: a draft, off the menu.
  mocks.pageFindFirst.mockResolvedValue({
    is_draft: true,
    is_public: false,
    show_in_student_menu: false,
  });
  mocks.queryRaw.mockResolvedValue([]);
  mocks.closeLivePageForDelete.mockResolvedValue({ ok: true });
});

describe('pages action — audit rows', () => {
  it('audits a delete against the page that was removed', async () => {
    const result = await route.action(actionArgs({ intent: 'delete', pageId: OWN_PAGE }));

    expect(result).toEqual({ success: true, intent: 'delete' });
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledExactlyOnceWith({
      request: sameObject(routeRequest),
      classroomId: 'class-1',
      userId: 'owner-1',
      role: 'OWNER',
      action: 'DELETE',
      resourceType: 'PAGES',
      resourceId: OWN_PAGE,
      metadata: { tool: 'web:pages.delete', title: 'Syllabus' },
    });
  });

  it('audits a status change with the flag pair it wrote', async () => {
    const result = await route.action(
      actionArgs({ pageId: OWN_PAGE, field: 'status', value: 'public' })
    );

    expect(result).toEqual({ success: true });
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: 'UPDATE',
        resourceType: 'PAGES',
        resourceId: OWN_PAGE,
        metadata: {
          tool: 'web:pages.status',
          field: 'status',
          value: 'public',
          is_draft: false,
          is_public: true,
        },
      })
    );
  });

  it('audits the student-menu toggle with the boolean it wrote', async () => {
    mocks.pageFindFirst.mockResolvedValue({
      is_draft: true,
      is_public: false,
      show_in_student_menu: true,
    });
    await route.action(
      actionArgs({ pageId: OWN_PAGE, field: 'show_in_student_menu', value: 'false' })
    );

    expect(mocks.addClassroomAuditLog).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: 'UPDATE',
        resourceId: OWN_PAGE,
        metadata: {
          tool: 'web:pages.show_in_student_menu',
          field: 'show_in_student_menu',
          // "false" read as a boolean, not as a truthy string.
          value: false,
        },
      })
    );
  });

  it('gives the two update intents distinct tool names', async () => {
    await route.action(actionArgs({ pageId: OWN_PAGE, field: 'status', value: 'private' }));
    await route.action(
      actionArgs({ pageId: OWN_PAGE, field: 'show_in_student_menu', value: 'true' })
    );

    const tools = mocks.addClassroomAuditLog.mock.calls.map(
      ([entry]) => (entry as { metadata: { tool: string } }).metadata.tool
    );
    expect(new Set(tools).size).toBe(2);
  });
});

describe('pages action — a row only for a change', () => {
  it('reads the stored flags under the row lock, then writes, in one transaction', async () => {
    await route.action(actionArgs({ pageId: OWN_PAGE, field: 'status', value: 'public' }));

    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    // The strength the UPDATE takes: an open insert referencing the page (a
    // comment, a tick) does not hold the toggle up. And the house limits.
    expect(String(mocks.queryRaw.mock.calls[0][0].join('?'))).toMatch(/FOR NO KEY UPDATE$/);
    expect(mocks.transactionOptions).toHaveBeenCalledExactlyOnceWith({
      isolationLevel: 'ReadCommitted',
      maxWait: 5_000,
      timeout: 15_000,
    });
    expect(mocks.pageFindFirst).toHaveBeenCalledWith({
      where: { id: OWN_PAGE, classroom_id: 'class-1' },
      select: { is_draft: true, is_public: true, show_in_student_menu: true },
    });
    expect(mocks.queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.pageFindFirst.mock.invocationCallOrder[0]
    );
    expect(mocks.pageFindFirst.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.updateMany.mock.invocationCallOrder[0]
    );
    expect(mocks.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: OWN_PAGE, classroom_id: 'class-1' },
      data: { is_draft: false, is_public: true },
    });
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
  });

  it('a status the page already has: the same answer, the same write, no row', async () => {
    const result = await route.action(
      actionArgs({ pageId: OWN_PAGE, field: 'status', value: 'draft' })
    );

    expect(result).toEqual({ success: true });
    expect(mocks.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: OWN_PAGE, classroom_id: 'class-1' },
      data: { is_draft: true, is_public: false },
    });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('a menu toggle to the value it already has: the same answer, no row', async () => {
    mocks.pageFindFirst.mockResolvedValue({
      is_draft: false,
      is_public: false,
      show_in_student_menu: true,
    });

    const result = await route.action(
      actionArgs({ pageId: OWN_PAGE, field: 'show_in_student_menu', value: 'true' })
    );

    expect(result).toEqual({ success: true });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('a page of another classroom: not found, every read and write bound to this classroom, no row', async () => {
    mocks.pageFindFirst.mockResolvedValue(null);
    mocks.updateMany.mockResolvedValue({ count: 0 });

    const result = await route.action(
      actionArgs({ pageId: FOREIGN_PAGE, field: 'show_in_student_menu', value: 'true' })
    );

    expect(result).toEqual({ error: 'Page not found' });
    expect(mocks.pageFindFirst.mock.calls[0][0].where).toEqual({
      id: FOREIGN_PAGE,
      classroom_id: 'class-1',
    });
    expect(mocks.queryRaw.mock.calls[0].slice(1)).toEqual([FOREIGN_PAGE, 'class-1']);
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });
});

describe('pages action — writes stay inside the authorized classroom', () => {
  it('binds a status update to the classroom and audits nothing when it matches no row', async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });

    const result = await route.action(
      actionArgs({ pageId: FOREIGN_PAGE, field: 'status', value: 'public' })
    );

    expect(result).toEqual({ error: 'Page not found' });
    expect(mocks.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: FOREIGN_PAGE, classroom_id: 'class-1' } })
    );
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('refuses to delete a page belonging to another classroom', async () => {
    // deletePage() resolves the page by id alone, so the classroom is proved
    // before it is ever called.
    mocks.findById.mockResolvedValue({ id: FOREIGN_PAGE, classroom_id: 'other-class' });

    const result = await route.action(actionArgs({ intent: 'delete', pageId: FOREIGN_PAGE }));

    expect(result).toEqual({ error: 'Page not found' });
    expect(mocks.deletePage).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('refuses to delete a page that does not exist', async () => {
    mocks.findById.mockResolvedValue(null);

    await expect(route.action(actionArgs({ intent: 'delete', pageId: 'nope' }))).resolves.toEqual({
      error: 'Page not found',
    });
    expect(mocks.deletePage).not.toHaveBeenCalled();
  });

  it('does not write or audit when the authorization gate throws', async () => {
    mocks.assertClassroomAccess.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    await expect(
      route.action(actionArgs({ pageId: OWN_PAGE, field: 'status', value: 'public' }))
    ).rejects.toBeInstanceOf(Response);
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });
});

describe('pages action — a live room is closed before the page is deleted', () => {
  it('closes the room for the page, with the authorized classroom, before deleting', async () => {
    const flagged = { ...CLASSROOM, collab_enabled: true };
    mocks.assertClassroomAccess.mockResolvedValue({
      userId: 'owner-1',
      classroom: flagged,
      membership: { id: 'm-1', role: 'OWNER' },
    });

    const result = await route.action(actionArgs({ intent: 'delete', pageId: OWN_PAGE }));

    expect(result).toEqual({ success: true, intent: 'delete' });
    expect(mocks.closeLivePageForDelete).toHaveBeenCalledExactlyOnceWith({
      pageId: OWN_PAGE,
      classroom: flagged,
    });
    expect(mocks.closeLivePageForDelete.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deletePage.mock.invocationCallOrder[0]
    );
  });

  it('refuses the delete, deleting and auditing nothing, when the room cannot be closed', async () => {
    mocks.closeLivePageForDelete.mockResolvedValue({ ok: false });

    const result = await route.action(actionArgs({ intent: 'delete', pageId: OWN_PAGE }));

    expect(result).toEqual({ error: 'This page could not be deleted right now. Try again.' });
    expect(mocks.deletePage).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('does not touch the live room of a page outside the authorized classroom', async () => {
    mocks.findById.mockResolvedValue({ id: FOREIGN_PAGE, classroom_id: 'class-2', title: 'X' });

    const result = await route.action(actionArgs({ intent: 'delete', pageId: FOREIGN_PAGE }));

    expect(result).toEqual({ error: 'Page not found' });
    expect(mocks.closeLivePageForDelete).not.toHaveBeenCalled();
    expect(mocks.deletePage).not.toHaveBeenCalled();
  });
});
