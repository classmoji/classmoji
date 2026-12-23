/**
 * classGradeSummary names its viewer to the grade-item loader, so a staff
 * member who is also enrolled has their own unreleased hand-ins withheld from
 * the class averages, as the gradebook withholds them.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadGradeItems: vi.fn(),
}));

vi.mock('../user.service.ts', () => ({
  findRepositoriesPerStudent: async () => [],
}));
vi.mock('../emojiMapping.service.ts', () => ({
  findByClassroomId: async () => ({}),
}));
vi.mock('../letterGradeMapping.service.ts', () => ({
  findByClassroomId: async () => [],
}));
vi.mock('../classroomMembership.service.ts', () => ({
  findByClassroomId: async () => [],
}));
vi.mock('../classroom.service.ts', () => ({
  getClassroomSettingsForServer: async () => null,
}));
vi.mock('../entitlement.service.ts', () => ({
  quizzesVisibleOrThrow: async () => true,
}));
vi.mock('../assignmentSubmission.service.ts', () => ({
  loadGradeItems: mocks.loadGradeItems,
}));

const { classGradeSummary } = await import('../dashboard.service.ts');

beforeEach(() => {
  mocks.loadGradeItems.mockReset();
  mocks.loadGradeItems.mockResolvedValue(new Map());
});

describe('classGradeSummary viewer', () => {
  it('passes the viewer to the grade items, so their own unreleased hand-ins are withheld', async () => {
    await classGradeSummary({ id: 'class-x', slug: 'intro-x' }, { viewerId: 'staff-1' });

    expect(mocks.loadGradeItems).toHaveBeenCalledWith({
      classroomId: 'class-x',
      quizzesVisible: true,
      viewerId: 'staff-1',
    });
  });

  it('withholds nothing when no viewer is named', async () => {
    await classGradeSummary({ id: 'class-x', slug: 'intro-x' });

    expect(mocks.loadGradeItems).toHaveBeenCalledWith({
      classroomId: 'class-x',
      quizzesVisible: true,
      viewerId: undefined,
    });
  });
});
