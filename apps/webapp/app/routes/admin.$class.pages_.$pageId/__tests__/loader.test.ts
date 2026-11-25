/**
 * The page editor window's loader: who may open it, and that the page is the
 * URL classroom's own. The classroom comes from the access check, the page from
 * its own row, so a page id from another classroom is a 404 (and no title leaks).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  findById: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: { page: { findById: (...a: unknown[]) => mocks.findById(...a) } },
}));
vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('~/components/features/ask-moji/viewing', () => ({ useAskMojiViewing: () => {} }));

import { loader } from '../route';
import { loader as teacherLoader } from '../../teacher.$class_.pages_.$pageId/route';

const call = (l: typeof loader, pageId = 'p-1') =>
  l({
    params: { class: 'cs1', pageId },
    request: new Request('https://app.test/admin/cs1/pages/p-1'),
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertClassroomAccess.mockResolvedValue({ classroom: { id: 'class-X' } });
});

describe('page editor window loader', () => {
  it('admits OWNER and TEACHER only, as a named PAGES action', async () => {
    mocks.findById.mockResolvedValue({ id: 'p-1', title: 'Syllabus', classroom_id: 'class-X' });
    await call(loader);
    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        classroomSlug: 'cs1',
        allowedRoles: ['OWNER', 'TEACHER'],
        resourceType: 'PAGES',
        attemptedAction: 'open_page_editor',
      })
    );
  });

  it("returns the classroom's own page: id and title, nothing else of the row", async () => {
    mocks.findById.mockResolvedValue({
      id: 'p-1',
      title: 'Syllabus',
      classroom_id: 'class-X',
      is_draft: true,
      created_by: 'someone',
    });
    const data = await call(loader);
    expect(data.page).toEqual({ id: 'p-1', title: 'Syllabus' });
  });

  it("is a 404 for another classroom's page, with no title in it", async () => {
    mocks.findById.mockResolvedValue({ id: 'p-9', title: 'Secret', classroom_id: 'class-Y' });
    const err = await call(loader, 'p-9').catch(e => e);
    expect(err).toBeInstanceOf(Response);
    expect((err as Response).status).toBe(404);
    expect(await (err as Response).text()).not.toContain('Secret');
  });

  it('is a 404 for a page that does not exist', async () => {
    mocks.findById.mockResolvedValue(null);
    const err = await call(loader).catch(e => e);
    expect((err as Response).status).toBe(404);
  });

  it('never reads the page when the access check refuses', async () => {
    mocks.assertClassroomAccess.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    const err = await call(loader).catch(e => e);
    expect((err as Response).status).toBe(403);
    expect(mocks.findById).not.toHaveBeenCalled();
  });

  it('is the same loader under /teacher', () => {
    expect(teacherLoader).toBe(loader);
  });
});
