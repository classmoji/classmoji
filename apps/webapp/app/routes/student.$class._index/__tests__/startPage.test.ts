import { describe, it, expect, vi, beforeEach } from 'vitest';

// The student start page (`default_student_page`) follows its own class's
// pages: a setting naming a page of another classroom lands on the dashboard.
const requireStudentAccessMock = vi.fn();
const findByIdMock = vi.fn();

vi.mock('~/utils/helpers', () => ({
  requireStudentAccess: (...a: unknown[]) => requireStudentAccessMock(...a),
}));
vi.mock('~/utils/studentRouteRedirect.server', () => ({
  staffRedirectFromStudentRoute: vi.fn(async () => null),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: { page: { findById: (...a: unknown[]) => findByIdMock(...a) } },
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

const page = (id: string, classroomId: string) => ({
  id,
  classroom_id: classroomId,
  show_in_student_menu: true,
  is_draft: false,
});

beforeEach(() => vi.clearAllMocks());

describe('student start page', () => {
  it('opens the page the setting names when it is a page of this class', async () => {
    findByIdMock.mockResolvedValue(page('page-x', X));
    expect(await load('page:page-x')).toBe('pages/page-x');
  });

  it('sends a student of X to the dashboard when the setting names a page of Y, never to it', async () => {
    findByIdMock.mockResolvedValue(page('page-y', Y));
    expect(await load('page:page-y')).toBe('dashboard');
  });
});
