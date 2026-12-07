import { describe, it, expect, vi, beforeEach } from 'vitest';

// The student start page (`default_student_page`) follows its own class's
// pages: a setting naming a page of another classroom lands on the dashboard.
const requireStudentAccessMock = vi.fn();
// The pages as the database holds them; the lookup applies its own where.
type Row = { id: string; classroom_id: string; show_in_student_menu: boolean; is_draft: boolean };
let pages: Row[] = [];
const findStudentStartPageMock = vi.fn(async (classroomId: string, pageId: string) => {
  const row = pages.find(
    p => p.id === pageId && p.classroom_id === classroomId && p.show_in_student_menu && !p.is_draft
  );
  return row ? { id: row.id } : null;
});

vi.mock('~/utils/helpers', () => ({
  requireStudentAccess: (...a: unknown[]) => requireStudentAccessMock(...a),
}));
vi.mock('~/utils/studentRouteRedirect.server', () => ({
  staffRedirectFromStudentRoute: vi.fn(async () => null),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    page: {
      findStudentStartPage: (classroomId: string, pageId: string) =>
        findStudentStartPageMock(classroomId, pageId),
    },
  },
}));

const { loader } = await import('../route.tsx');

const X = 'classroom-x';
const Y = 'classroom-y';

const load = async (setting: string) => {
  requireStudentAccessMock.mockResolvedValue({
    classroom: { id: X, settings: { default_student_page: setting } },
  });
  const request = new Request('https://app.test/student/class-x');
  const response = (await loader({
    params: { class: 'class-x' },
    request,
    url: new URL(request.url),
  } as never)) as Response;
  return response.headers.get('Location');
};

const page = (id: string, classroomId: string, extra: Partial<Row> = {}): Row => ({
  id,
  classroom_id: classroomId,
  show_in_student_menu: true,
  is_draft: false,
  ...extra,
});

beforeEach(() => vi.clearAllMocks());

describe('student start page', () => {
  it('opens the page the setting names when it is a page of this class', async () => {
    pages = [page('page-x', X)];
    expect(await load('page:page-x')).toBe('pages/page-x');
    // Looked up in this class, the gate's.
    expect(findStudentStartPageMock).toHaveBeenCalledWith(X, 'page-x');
  });

  it('sends a student of X to the dashboard when the setting names a page of Y, never to it', async () => {
    pages = [page('page-y', Y)];
    expect(await load('page:page-y')).toBe('dashboard');
    expect(findStudentStartPageMock).toHaveBeenCalledWith(X, 'page-y');
  });

  it('sends them to the dashboard for a draft or a page out of the student menu', async () => {
    pages = [
      page('draft', X, { is_draft: true }),
      page('hidden', X, { show_in_student_menu: false }),
    ];
    expect(await load('page:draft')).toBe('dashboard');
    expect(await load('page:hidden')).toBe('dashboard');
  });
});
