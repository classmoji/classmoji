/**
 * The student report's action owns three writes: the staff note and the
 * letter override (owner and teacher), and the school id (owner only). Every
 * write is bound to the student's membership in THIS classroom, resolved from
 * the URL, never from an id in the body; an outsider's login 404s.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomStaff: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  findStudentByLoginInClassroom: vi.fn(),
  findStudentByIdInClassroom: vi.fn(),
  updateInClassroom: vi.fn(),
  userUpdate: vi.fn(),
  addAuditLog: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  findLetterGradeMappings: vi.fn(),
  recordRefusal: vi.fn(),
  isLaunchOnlyUser: vi.fn(),
}));

vi.mock('@classmoji/services/launch-only', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => mocks.isLaunchOnlyUser(...a),
}));

vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMutationRefusal: async () => {},
  recordRefusal: (...a: unknown[]) => mocks.recordRefusal(...a),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomStaff: (...a: unknown[]) => mocks.requireClassroomStaff(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));
vi.mock('~/utils/helpers', () => ({
  addAuditLog: (...a: unknown[]) => mocks.addAuditLog(...a),
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('~/components', () => ({ LateOverrideButton: () => null }));
vi.mock('~/components/features/grading/GradeBadges', () => ({ default: () => null }));
vi.mock('~/components/features/assignments/AssignmentsTable', () => ({
  ASSIGNMENT_TYPE_META: {},
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomMembership: {
      findStudentByLoginInClassroom: (...a: unknown[]) => mocks.findStudentByLoginInClassroom(...a),
      findStudentByIdInClassroom: (...a: unknown[]) => mocks.findStudentByIdInClassroom(...a),
      updateInClassroom: (...a: unknown[]) => mocks.updateInClassroom(...a),
    },
    user: { update: (...a: unknown[]) => mocks.userUpdate(...a) },
    letterGradeMapping: {
      findByClassroomId: (...a: unknown[]) => mocks.findLetterGradeMappings(...a),
    },
  },
}));

const { action } = await import('../route');
const { expectAwaitsWrite } = await import('../../../__tests__/support/awaitedWrite.ts');

const call = (body: Record<string, unknown>) =>
  action({
    request: new Request('http://x/admin/cs101/students/alice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    params: { class: 'cs101', login: 'alice' },
    context: {},
  } as never);

const enrollment = { id: 'm-1', user: { id: 'u-1' } };

describe('student report action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'staff-1',
      classroom: { id: 'c-1', status: 'ACTIVE' },
      membership: { role: 'TEACHER' },
    });
    mocks.findStudentByLoginInClassroom.mockResolvedValue(enrollment);
    mocks.isLaunchOnlyUser.mockResolvedValue(false);
    mocks.updateInClassroom.mockResolvedValue({ id: 'm-1' });
    mocks.findLetterGradeMappings.mockResolvedValue([
      { letter_grade: 'A', min_grade: 93 },
      { letter_grade: 'B+', min_grade: 87 },
    ]);
  });

  it('saves the staff note on the membership resolved from the URL', async () => {
    const result = await call({ intent: 'update-comment', comment: 'Extension agreed' });
    expect(mocks.updateInClassroom).toHaveBeenCalledWith('m-1', 'c-1', {
      comment: 'Extension agreed',
    });
    expect(result).toEqual({ ok: true, intent: 'update-comment' });
  });

  it('an empty note clears it rather than being rejected', async () => {
    await call({ intent: 'update-comment', comment: '' });
    expect(mocks.updateInClassroom).toHaveBeenCalledWith('m-1', 'c-1', { comment: '' });
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ cleared: true }) })
    );
  });

  it('never records the note text in the audit trail', async () => {
    await call({ intent: 'update-comment', comment: 'private' });
    const entry = mocks.addClassroomAuditLog.mock.calls[0][0] as {
      metadata: Record<string, unknown>;
    };
    expect(JSON.stringify(entry.metadata)).not.toContain('private');
  });

  it('names the student by user id on both rows, the membership beside it', async () => {
    await call({ intent: 'update-comment', comment: 'Extension agreed' });
    await call({ intent: 'update-letter-grade', letter_grade: 'B+' });
    expect(mocks.addClassroomAuditLog.mock.calls.map(([row]) => row)).toEqual([
      expect.objectContaining({
        action: 'UPDATE',
        resourceType: 'GRADES',
        resourceId: 'u-1',
        metadata: { tool: 'web:student.update_comment', cleared: false, membership_id: 'm-1' },
      }),
      expect.objectContaining({
        action: 'UPDATE',
        resourceType: 'GRADES',
        resourceId: 'u-1',
        metadata: {
          tool: 'web:student.update_letter_grade',
          letter_grade: 'B+',
          membership_id: 'm-1',
        },
      }),
    ]);
  });

  it('sets and clears the letter override', async () => {
    await call({ intent: 'update-letter-grade', letter_grade: 'A' });
    expect(mocks.updateInClassroom).toHaveBeenCalledWith('m-1', 'c-1', { letter_grade: 'A' });
    await call({ intent: 'update-letter-grade', letter_grade: null });
    expect(mocks.updateInClassroom).toHaveBeenLastCalledWith('m-1', 'c-1', { letter_grade: null });
  });

  it("refuses a letter that is not on the classroom's scale, writing nothing", async () => {
    const result = await call({ intent: 'update-letter-grade', letter_grade: 'Z' });
    expect(result).toEqual({ error: 'That letter is not on this classroom’s scale.' });
    expect(mocks.findLetterGradeMappings).toHaveBeenCalledWith('c-1');
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    [{ intent: 'update-comment', comment: 'x' }],
    [{ intent: 'update-letter-grade', letter_grade: 'A' }],
  ])('refuses staff writing their own student row (%o), and records it', async body => {
    mocks.findStudentByLoginInClassroom.mockResolvedValue({ id: 'm-1', user: { id: 'staff-1' } });
    const result = await call(body);
    expect(result).toEqual({ error: 'You cannot set your own letter or note.' });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(mocks.recordRefusal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 'staff-1', role: 'TEACHER' }),
      { tool: 'web:admin.students_.$login', reason: 'self' }
    );
  });

  it('refuses a note over the length bound', async () => {
    const result = await call({ intent: 'update-comment', comment: 'x'.repeat(10_001) });
    expect(result).toEqual({ error: 'A note can be at most 10,000 characters.' });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it('lets the owner change the school id, on the user row', async () => {
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'owner-1',
      classroom: { id: 'c-1', status: 'ACTIVE' },
      membership: { role: 'OWNER' },
    });
    await call({ intent: 'update-school-id', school_id: ' 12345 ' });
    expect(mocks.userUpdate).toHaveBeenCalledWith('u-1', { school_id: '12345' });
  });

  it('waits for the school id audit row before answering', async () => {
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'owner-1',
      classroom: { id: 'c-1', status: 'ACTIVE' },
      membership: { role: 'OWNER' },
    });
    const result = await expectAwaitsWrite(mocks.addAuditLog, () =>
      call({ intent: 'update-school-id', school_id: '12345' })
    );
    expect(result).toEqual({ ok: true, intent: 'update-school-id' });
    expect(mocks.addAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'UPDATE',
        metadata: { tool: 'web:student.update_school_id', field: 'school_id' },
      })
    );
  });

  it('refuses the owner a school id for an account an LMS launch made, and writes nothing', async () => {
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'owner-1',
      classroom: { id: 'c-1', status: 'ACTIVE' },
      membership: { role: 'OWNER' },
    });
    mocks.isLaunchOnlyUser.mockResolvedValue(true);

    const result = await call({ intent: 'update-school-id', school_id: '12345' });

    // Asked about the student the URL names.
    expect(mocks.isLaunchOnlyUser).toHaveBeenCalledWith('u-1');
    expect(result).toEqual({
      error:
        'This student opens the class from an LMS course, so their school ID can’t be set here.',
    });
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.addAuditLog).not.toHaveBeenCalled();
  });

  it('asks about the URL’s student, whatever id the body carries', async () => {
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'owner-1',
      classroom: { id: 'c-1', status: 'ACTIVE' },
      membership: { role: 'OWNER' },
    });
    mocks.isLaunchOnlyUser.mockImplementation(async (id: string) => id === 'u-1');

    await call({ intent: 'update-school-id', school_id: '1', user_id: 'u-other' });

    expect(mocks.isLaunchOnlyUser).toHaveBeenCalledWith('u-1');
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('refuses a school id change from a teacher', async () => {
    await expect(call({ intent: 'update-school-id', school_id: '1' })).rejects.toMatchObject({
      status: 403,
    });
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('404s for a login that is not a student of this classroom', async () => {
    mocks.findStudentByLoginInClassroom.mockResolvedValue(null);
    await expect(call({ intent: 'update-comment', comment: 'x' })).rejects.toMatchObject({
      status: 404,
    });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it('rejects an unknown intent', async () => {
    expect(await call({ intent: 'nope' })).toEqual({ error: 'Unknown action.' });
  });
});

describe('student report action, by user id', () => {
  const byId = async (routeModule: string, userId: string) => {
    const { action: idAction } = (await import(routeModule)) as typeof import('../route');
    return idAction({
      request: new Request(`http://x/admin/cs101/students/id/${userId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ intent: 'update-comment', comment: 'x' }),
      }),
      params: { class: 'cs101', userId },
      context: {},
    } as never);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'staff-1',
      classroom: { id: 'c-1', status: 'ACTIVE' },
      membership: { role: 'TEACHER' },
    });
    mocks.findStudentByIdInClassroom.mockResolvedValue(enrollment);
  });

  it.each([
    ['../../admin.$class.students_.id.$userId/route'],
    ['../../teacher.$class_.students_.id.$userId/route'],
  ])('%s resolves the student by id inside the gated classroom', async routeModule => {
    await byId(routeModule, 'u-1');
    expect(mocks.findStudentByIdInClassroom).toHaveBeenCalledWith('c-1', 'u-1');
    expect(mocks.findStudentByLoginInClassroom).not.toHaveBeenCalled();
    expect(mocks.updateInClassroom).toHaveBeenCalledWith('m-1', 'c-1', { comment: 'x' });
  });

  it('404s for an id that is not a student of this classroom, writing nothing', async () => {
    mocks.findStudentByIdInClassroom.mockResolvedValue(null);
    await expect(
      byId('../../admin.$class.students_.id.$userId/route', 'u-elsewhere')
    ).rejects.toMatchObject({ status: 404 });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });
});
