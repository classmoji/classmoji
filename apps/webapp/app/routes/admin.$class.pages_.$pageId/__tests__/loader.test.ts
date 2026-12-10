/**
 * The page editor window's loader: who may open it, and that the page is the
 * URL classroom's own. The classroom comes from the access check, the page from
 * its own row, so a page id from another classroom is a 404 (and no title leaks).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  findById: vi.fn(),
  findModuleById: vi.fn(),
  findAssignmentByIdInClassroom: vi.fn(),
  pageShareUrlFor: vi.fn(),
  shareUrl: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    page: { findById: (...a: unknown[]) => mocks.findById(...a) },
    module: { findById: (...a: unknown[]) => mocks.findModuleById(...a) },
    assignment: {
      findByIdInClassroom: (...a: unknown[]) => mocks.findAssignmentByIdInClassroom(...a),
    },
  },
  pageShareUrlFor: (...a: unknown[]) => mocks.pageShareUrlFor(...a),
}));
vi.mock('~/hooks', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('~/components/features/ask-moji/viewing', () => ({ useAskMojiViewing: () => {} }));

import { loader } from '../route';
import { loader as teacherLoader } from '../../teacher.$class_.pages_.$pageId/route';

const call = (l: typeof loader, pageId = 'p-1', query = '') =>
  l({
    params: { class: 'cs1', pageId },
    request: new Request(`https://app.test/admin/cs1/pages/${pageId}${query}`),
  } as never);

const BASE_PAGE = {
  id: 'p-1',
  title: 'Syllabus',
  classroom_id: 'class-X',
  is_draft: false,
  is_public: true,
  show_in_student_menu: true,
  updated_at: new Date(),
  creator: null,
  links: [],
};

const CLASSROOM = { id: 'class-X', slug: 'cs1', status: 'ACTIVE', is_archived: false };

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  mocks.assertClassroomAccess.mockResolvedValue({ classroom: CLASSROOM });
  mocks.shareUrl.mockImplementation((p: { id: string }) => `https://cs1.site.test/${p.id}`);
  mocks.pageShareUrlFor.mockResolvedValue(mocks.shareUrl);
});

describe('page editor window loader', () => {
  it('admits OWNER and TEACHER only, as a named PAGES action', async () => {
    mocks.findById.mockResolvedValue({
      id: 'p-1',
      title: 'Syllabus',
      classroom_id: 'class-X',
      updated_at: new Date(),
    });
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

  it("returns the classroom's own page with only what the header row shows", async () => {
    mocks.findById.mockResolvedValue({
      id: 'p-1',
      title: 'Syllabus',
      classroom_id: 'class-X',
      is_draft: false,
      is_public: true,
      show_in_student_menu: true,
      updated_at: new Date('2026-11-24T20:00:00Z'),
      created_by: 'user-1',
      creator: { name: 'Kate' },
      links: [
        { repository: { id: 'repo-1', title: 'Sprint 4' }, assignment: null },
        { repository: null, assignment: { id: 'asg-1', title: 'Design' } },
        { repository: { id: 'repo-1', title: 'Sprint 4' }, assignment: null },
        { repository: null, assignment: null },
      ],
    });
    const data = await call(loader);
    expect(data.page).toEqual({
      id: 'p-1',
      title: 'Syllabus',
      status: 'public',
      shareUrl: 'https://cs1.site.test/p-1',
      showInStudentMenu: true,
      updatedAt: '2026-11-24T20:00:00.000Z',
      createdBy: 'Kate',
      linkedTo: [
        { id: 'repo-1', title: 'Sprint 4', type: 'repository' },
        { id: 'asg-1', title: 'Design', type: 'assignment' },
      ],
    });
  });

  it.each([
    [{ is_draft: true, is_public: true }, 'draft'],
    [{ is_draft: false, is_public: true }, 'public'],
    [{ is_draft: false, is_public: false }, 'private'],
  ])('reads status from the draft and public flags: %j is %s', async (flags, status) => {
    mocks.findById.mockResolvedValue({
      id: 'p-1',
      title: 'T',
      classroom_id: 'class-X',
      show_in_student_menu: false,
      updated_at: new Date(),
      creator: null,
      links: [],
      ...flags,
    });
    const data = await call(loader);
    expect(data.page.status).toBe(status);
    expect(data.page.createdBy).toBeNull();
    expect(data.page.linkedTo).toEqual([]);
  });

  it("gives the page's shareable address by the shared rule, from the gate's classroom", async () => {
    vi.stubEnv('PAGES_URL', 'https://pages.test');
    mocks.findById.mockResolvedValue({ ...BASE_PAGE, slug: 'syllabus' });
    const data = await call(loader);
    expect(mocks.pageShareUrlFor).toHaveBeenCalledWith(CLASSROOM, 'cs1');
    expect(mocks.shareUrl).toHaveBeenCalledWith({
      id: 'p-1',
      slug: 'syllabus',
      is_draft: false,
      is_public: true,
    });
    expect(data.page.shareUrl).toBe('https://cs1.site.test/p-1');
    expect(data.pagesUrl).toBe('https://pages.test');
  });

  it("builds a draft's address as if published, for the moment its status changes", async () => {
    mocks.findById.mockResolvedValue({ ...BASE_PAGE, slug: null, is_draft: true });
    const data = await call(loader);
    expect(data.page.status).toBe('draft');
    expect(mocks.shareUrl).toHaveBeenCalledWith({
      id: 'p-1',
      slug: null,
      is_draft: false,
      is_public: true,
    });
    expect(data.page.shareUrl).toBe('https://cs1.site.test/p-1');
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
    expect(mocks.pageShareUrlFor).not.toHaveBeenCalled();
  });

  it('is the same loader under /teacher', () => {
    expect(teacherLoader).toBe(loader);
  });
});

describe("the breadcrumb's back link (?assignmentId / ?moduleId)", () => {
  beforeEach(() => {
    mocks.findById.mockResolvedValue(BASE_PAGE);
  });

  it('names the assignment it was opened from, when it is this classroom\'s own', async () => {
    mocks.findAssignmentByIdInClassroom.mockResolvedValue({
      id: 'a-1',
      title: 'Hello World Part 1',
    });
    const data = await call(loader, 'p-1', '?assignmentId=a-1');

    expect(mocks.findAssignmentByIdInClassroom).toHaveBeenCalledWith('a-1', 'class-X');
    expect(data.assignment).toEqual({ id: 'a-1', title: 'Hello World Part 1', from: null });
    expect(mocks.findModuleById).not.toHaveBeenCalled();
  });

  it('carries the assignment page\'s own ?from along, for the round trip back to it', async () => {
    mocks.findAssignmentByIdInClassroom.mockResolvedValue({
      id: 'a-1',
      title: 'Hello World Part 1',
    });
    const data = await call(loader, 'p-1', '?assignmentId=a-1&from=grading');

    expect(data.assignment).toEqual({ id: 'a-1', title: 'Hello World Part 1', from: 'grading' });
  });

  it("does not trust an assignment id outside the page's own classroom", async () => {
    mocks.findAssignmentByIdInClassroom.mockResolvedValue(null);
    const data = await call(loader, 'p-1', '?assignmentId=a-other');

    expect(data.assignment).toBeNull();
  });

  it('never looks up an assignment with no ?assignmentId', async () => {
    const data = await call(loader);

    expect(mocks.findAssignmentByIdInClassroom).not.toHaveBeenCalled();
    expect(data.assignment).toBeNull();
  });

  it("still resolves a published module's own crumb when there is no assignment id", async () => {
    mocks.findModuleById.mockResolvedValue({
      id: 'm-1',
      title: 'Week 4',
      classroom_id: 'class-X',
      is_published: true,
    });
    const data = await call(loader, 'p-1', '?moduleId=m-1');

    expect(data.module).toEqual({ id: 'm-1', title: 'Week 4' });
    expect(data.assignment).toBeNull();
  });

  it('prefers the assignment crumb over a module id sent alongside it', async () => {
    mocks.findModuleById.mockResolvedValue({
      id: 'm-1',
      title: 'Week 4',
      classroom_id: 'class-X',
      is_published: true,
    });
    mocks.findAssignmentByIdInClassroom.mockResolvedValue({ id: 'a-1', title: 'Lab 1' });
    const data = await call(loader, 'p-1', '?moduleId=m-1&assignmentId=a-1');

    expect(data.assignment).toEqual({ id: 'a-1', title: 'Lab 1', from: null });
    expect(data.module).toBeNull();
  });
});
