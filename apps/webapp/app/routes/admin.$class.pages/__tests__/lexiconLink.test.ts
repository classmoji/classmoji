/**
 * The pages views' "Lexicon" link: each loader says whether the class has a
 * term, read only after its own gate and only for the classroom that gate
 * resolved (never one the request names). A refused caller gets no read.
 *
 * The staff list (`/admin`, `/teacher`: OWNER and TEACHER; `/assistant`: plus
 * ASSISTANT) and the student view (any member, pending invites included:
 * every member reads the terms).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  requireClassroomMember: vi.fn(),
  hasTerms: vi.fn(),
  findByClassroomId: vi.fn(),
  getRecentViewersForPaths: vi.fn(),
  loadPagesNav: vi.fn(),
  pageFindFirst: vi.fn(),
  findPublishedForClassroom: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
}));
vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomMember: (...a: unknown[]) => mocks.requireClassroomMember(...a),
}));
vi.mock('~/utils/pagesNav.server', () => ({
  loadPagesNav: (...a: unknown[]) => mocks.loadPagesNav(...a),
}));
vi.mock('~/utils/classroomForClient', () => ({ classroomForClient: (c: unknown) => c }));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    page: {
      findFirst: (...a: unknown[]) => mocks.pageFindFirst(...a),
    },
  }),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    lexicon: { hasTerms: (...a: unknown[]) => mocks.hasTerms(...a) },
    page: {
      findByClassroomId: (...a: unknown[]) => mocks.findByClassroomId(...a),
      findPublishedForClassroom: (...a: unknown[]) => mocks.findPublishedForClassroom(...a),
    },
    resourceView: {
      getRecentViewersForPaths: (...a: unknown[]) => mocks.getRecentViewersForPaths(...a),
    },
  },
}));
vi.mock('~/components/features/ask-moji/viewing', () => ({ useAskMojiViewing: () => {} }));

import { adminLoader, teachingTeamLoader } from '../loader.server';
import { loader as studentLoader } from '../../student.$class.pages/route';

const X = 'class-X';

const args = (prefix: string, classSlug = 'cs-x') =>
  ({
    params: { class: classSlug },
    request: new Request(`https://app.test/${prefix}/${classSlug}/pages`),
  }) as never;

const refusal = () => new Response('Forbidden', { status: 403 });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertClassroomAccess.mockResolvedValue({ classroom: { id: X } });
  mocks.requireClassroomMember.mockResolvedValue({ classroom: { id: X } });
  mocks.findByClassroomId.mockResolvedValue([]);
  mocks.getRecentViewersForPaths.mockResolvedValue(new Map());
  mocks.loadPagesNav.mockResolvedValue({
    homePageId: null,
    siteOrigin: null,
    siteSlugByPageId: {},
  });
  mocks.findPublishedForClassroom.mockResolvedValue([]);
  mocks.hasTerms.mockResolvedValue(true);
});

describe('the staff pages list', () => {
  it("says whether the gate's classroom has a term, with the pages app's address", async () => {
    const data = await adminLoader(args('admin'));
    expect(mocks.hasTerms).toHaveBeenCalledWith({ classroomId: X });
    expect(data).toMatchObject({ hasLexicon: true, pagesUrl: expect.any(String) });

    mocks.hasTerms.mockResolvedValue(false);
    expect(await teachingTeamLoader(args('assistant'))).toMatchObject({ hasLexicon: false });
  });

  it('reads the classroom the gate resolved, not the one in the address', async () => {
    mocks.assertClassroomAccess.mockResolvedValue({ classroom: { id: 'class-Y' } });
    await adminLoader(args('admin', 'cs-x'));
    expect(mocks.hasTerms).toHaveBeenCalledWith({ classroomId: 'class-Y' });
  });

  it('keeps its gate: OWNER and TEACHER, plus ASSISTANT on /assistant; a refusal reads nothing', async () => {
    await adminLoader(args('admin'));
    expect(mocks.assertClassroomAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowedRoles: ['OWNER', 'TEACHER'] })
    );
    await teachingTeamLoader(args('assistant'));
    expect(mocks.assertClassroomAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'] })
    );

    mocks.hasTerms.mockClear();
    mocks.assertClassroomAccess.mockRejectedValue(refusal());
    await expect(adminLoader(args('admin'))).rejects.toBeInstanceOf(Response);
    await expect(teachingTeamLoader(args('assistant'))).rejects.toBeInstanceOf(Response);
    expect(mocks.hasTerms).not.toHaveBeenCalled();
  });
});

describe('the student pages view', () => {
  it("says whether the gate's classroom has a term", async () => {
    const data = await studentLoader(args('student'));
    expect(mocks.requireClassroomMember).toHaveBeenCalledWith(expect.any(Request), 'cs-x');
    expect(mocks.hasTerms).toHaveBeenCalledWith({ classroomId: X });
    expect(data).toMatchObject({ hasLexicon: true });

    mocks.hasTerms.mockResolvedValue(false);
    expect(await studentLoader(args('student'))).toMatchObject({ hasLexicon: false });
  });

  it('reads the classroom the gate resolved; a refused non-member gets no read', async () => {
    mocks.requireClassroomMember.mockResolvedValue({ classroom: { id: 'class-Y' } });
    await studentLoader(args('student', 'cs-x'));
    expect(mocks.hasTerms).toHaveBeenCalledWith({ classroomId: 'class-Y' });
    // With no front page, the fallback list is the gate's classroom's too.
    expect(mocks.findPublishedForClassroom).toHaveBeenCalledExactlyOnceWith('class-Y');

    mocks.hasTerms.mockClear();
    mocks.findPublishedForClassroom.mockClear();
    mocks.requireClassroomMember.mockRejectedValue(refusal());
    await expect(studentLoader(args('student'))).rejects.toBeInstanceOf(Response);
    expect(mocks.hasTerms).not.toHaveBeenCalled();
    expect(mocks.findPublishedForClassroom).not.toHaveBeenCalled();
  });
});
