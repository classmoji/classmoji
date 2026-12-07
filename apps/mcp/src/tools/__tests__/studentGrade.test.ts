/**
 * student_grade_update — a student's letter override and private staff note.
 *
 * Driven through a REAL McpServer over the in-memory transport, so the
 * registry's role gate, Ask Moji's role ceiling and the mutation rule (LOCKED
 * is read-only for non-owners) run as in production. `@classmoji/services` is
 * faked with an in-memory membership table keyed by classroom, user and role
 * (the one lookup resolves both the caller and the target, so a loose fake
 * would make the cross-classroom cases pass for the wrong reason);
 * `audit.record` is the real rule over a fake `create`.
 *
 * Pinned: OWNER and TEACHER only; the target is the STUDENT membership in the
 * call's classroom (user A vs B, classroom X vs Y); the write is bound to that
 * classroom; a letter outside the scale is refused; clearing works; a call
 * that changes nothing writes no row; a row never carries the note's text.
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASK_MOJI_CLIENT_ID } from '@classmoji/auth/mcp-token';
import type { Role } from '@classmoji/database/client';
import type { Viewer } from '../../auth/resolveViewer.ts';

interface MembershipRow {
  id: string;
  classroom_id: string;
  user_id: string;
  role: Role;
  letter_grade: string | null;
  comment: string | null;
}

const mocks = vi.hoisted(() => ({
  findAll: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  updateInClassroom: vi.fn(),
  findLetters: vi.fn(),
  auditCreate: vi.fn(),
  nonMember: vi.fn(),
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services', () => ({
  HelperService: {},
  ClassmojiService: {
    classroom: {
      findAll: (...a: unknown[]) => mocks.findAll(...a),
      getClassroomForUI: (c: unknown) => c,
      getTimeZone: async () => null,
      findByUserId: async () => [],
    },
    classroomMembership: {
      findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
      updateInClassroom: (...a: unknown[]) => mocks.updateInClassroom(...a),
      rolesInClassroom: async () => [],
      isTestStudent: async () => false,
    },
    letterGradeMapping: { findByClassroomId: (...a: unknown[]) => mocks.findLetters(...a) },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      recordNonMemberRefusal: (...a: unknown[]) => mocks.nonMember(...a),
      record: (row: unknown) =>
        import('../../__tests__/support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
    },
  },
}));

const { studentGradeUpdateTool, STAFF_NOTE_MAX_CHARS } = await import('../studentGrade.ts');
const { buildMcpServer, registerToolDefinition, toolAnnotations } =
  await import('../../mcp/registry.ts');
const { resetRateLimits } = await import('../../mcp/rateLimit.ts');

// ─── Fixtures ────────────────────────────────────────────────────────────────

const STUDENT_A = '11111111-1111-4111-8111-111111111111';
const STUDENT_B = '22222222-2222-4222-8222-222222222222';
/** Enrolled in classroom Y only. */
const STUDENT_Y = '33333333-3333-4333-8333-333333333333';
/** A TEACHER of X who is also enrolled in X as a STUDENT. */
const TEACHER_STUDENT = '44444444-4444-4444-8444-444444444444';
const NOBODY = '55555555-5555-4555-8555-555555555555';

const CLASS_X = { id: 'class-x', slug: 'x', status: 'ACTIVE' };
const CLASS_Y = { id: 'class-y', slug: 'y', status: 'ACTIVE' };
let classrooms: Array<{ id: string; slug: string; status: string }> = [];
let table: MembershipRow[] = [];

const LETTERS: Record<string, Array<{ letter_grade: string; min_grade: number }>> = {
  'class-x': [
    { letter_grade: 'A', min_grade: 93 },
    { letter_grade: 'A-', min_grade: 90 },
    { letter_grade: 'B+', min_grade: 87 },
  ],
  'class-y': [{ letter_grade: 'P', min_grade: 60 }],
};

const NOTE = 'Struggling with recursion; met twice in office hours';

function row(
  classroomId: string,
  userId: string,
  role: Role,
  extra: Partial<MembershipRow> = {}
): MembershipRow {
  return {
    id: `m-${classroomId}-${userId}-${role}`,
    classroom_id: classroomId,
    user_id: userId,
    role,
    letter_grade: null,
    comment: null,
    ...extra,
  };
}

const findRow = (classroomId: string, userId: string, role: Role) =>
  table.find(m => m.classroom_id === classroomId && m.user_id === userId && m.role === role);

beforeAll(() => {
  registerToolDefinition(studentGradeUpdateTool as never);
});

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  resetRateLimits();
  classrooms = [CLASS_X, CLASS_Y];
  table = [
    row('class-x', 'owner-x', 'OWNER'),
    row('class-x', 'teacher-x', 'TEACHER'),
    row('class-x', 'ta-x', 'ASSISTANT'),
    row('class-x', TEACHER_STUDENT, 'TEACHER'),
    row('class-x', TEACHER_STUDENT, 'STUDENT'),
    row('class-x', 'owner-teacher', 'OWNER'),
    row('class-x', 'owner-teacher', 'TEACHER'),
    row('class-x', STUDENT_A, 'STUDENT', { letter_grade: 'B+', comment: 'older note' }),
    row('class-x', STUDENT_B, 'STUDENT'),
    row('class-y', 'teacher-y', 'TEACHER'),
    row('class-y', STUDENT_Y, 'STUDENT'),
  ];
  mocks.findAll.mockImplementation(async (where: { slug: string }) =>
    classrooms.filter(c => c.slug === where.slug)
  );
  // findFirst semantics, keyed by classroom, user AND role.
  mocks.findByClassroomAndUser.mockImplementation(
    async (classroomId: string, userId: string, roles: Role | Role[] | null) => {
      const wanted = roles === null ? null : Array.isArray(roles) ? roles : [roles];
      return (
        table.find(
          m =>
            m.classroom_id === classroomId &&
            m.user_id === userId &&
            (wanted === null || wanted.includes(m.role))
        ) ?? null
      );
    }
  );
  // Bound to the classroom, like the real updateMany.
  mocks.updateInClassroom.mockImplementation(
    async (
      id: string,
      classroomId: string,
      updates: Partial<MembershipRow>,
      options: { role?: Role } = {}
    ) => {
      const target = table.find(
        m =>
          m.id === id &&
          m.classroom_id === classroomId &&
          (!options.role || m.role === options.role)
      );
      if (!target) return false;
      Object.assign(target, updates);
      return true;
    }
  );
  mocks.findLetters.mockImplementation(async (classroomId: string) => LETTERS[classroomId] ?? []);
  mocks.auditCreate.mockResolvedValue({ id: 'row-1' });
  mocks.nonMember.mockResolvedValue({ written: true });
});

function viewer(userId: string, overrides: Partial<Viewer> = {}): Viewer {
  return { userId, clientId: 'personal-client', scopes: new Set(['read', 'write']), ...overrides };
}

async function call(v: Viewer, args: Record<string, unknown>) {
  const server = buildMcpServer(v);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'student-grade-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = (await client.callTool({ name: 'student_grade_update', arguments: args })) as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  };
  return { ...result, text: result.content[0]?.text ?? '' };
}

const parse = (result: { text: string }) => JSON.parse(result.text);

/** The GRADES rows written (refusals' ACCESS_DENIED rows left out). */
const gradeRows = () =>
  mocks.auditCreate.mock.calls
    .map(([r]) => r as Record<string, unknown>)
    .filter(r => r.resource_type === 'GRADES');

const OWNER = viewer('owner-x');
const TEACHER = viewer('teacher-x');

// ─── Definition ──────────────────────────────────────────────────────────────

describe('student_grade_update definition', () => {
  it('is an OWNER/TEACHER write with the destructive, idempotent, closed-world hints', () => {
    expect(studentGradeUpdateTool.scope).toBe('write');
    expect(studentGradeUpdateTool.roles).toEqual(['OWNER', 'TEACHER']);
    expect(toolAnnotations(studentGradeUpdateTool as never)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it('keeps its description under 1,500 bytes and says who sees what', () => {
    const { description } = studentGradeUpdateTool;
    expect(Buffer.byteLength(description, 'utf8')).toBeLessThan(1500);
    expect(description).toMatch(/final letter once the owner releases final grades/);
    expect(description).toMatch(/never shown to students/);
  });
});

// ─── Writes ──────────────────────────────────────────────────────────────────

describe('student_grade_update writes', () => {
  it('sets both fields in one write bound to the call classroom, one row per field', async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_B,
      letter_override: 'A-',
      staff_note: NOTE,
    });
    expect(result.isError).toBeFalsy();
    expect(parse(result)).toEqual({
      success: true,
      student_id: STUDENT_B,
      letter_override: 'A-',
      note_set: true,
      changed: ['letter_override', 'staff_note'],
    });

    // The target's STUDENT membership in X, written with X's id from the server.
    expect(mocks.updateInClassroom).toHaveBeenCalledTimes(1);
    expect(mocks.updateInClassroom).toHaveBeenCalledWith(
      `m-class-x-${STUDENT_B}-STUDENT`,
      'class-x',
      {
        letter_grade: 'A-',
        comment: NOTE,
      },
      { role: 'STUDENT' }
    );
    expect(findRow('class-x', STUDENT_B, 'STUDENT')).toMatchObject({
      letter_grade: 'A-',
      comment: NOTE,
    });

    const rows = gradeRows();
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r).toMatchObject({
        user_id: 'teacher-x',
        classroom_id: 'class-x',
        role: 'TEACHER',
        resource_type: 'GRADES',
        resource_id: STUDENT_B,
        action: 'UPDATE',
      });
    }
    expect(rows[0].data).toMatchObject({
      tool: 'student_grade_update',
      via: 'mcp',
      membership_id: `m-class-x-${STUDENT_B}-STUDENT`,
      letter_grade: 'A-',
    });
    expect(rows[1].data).toMatchObject({
      tool: 'student_grade_update',
      membership_id: `m-class-x-${STUDENT_B}-STUDENT`,
      cleared: false,
    });
    // The note's text is in no row, and not in the answer either.
    expect(JSON.stringify(mocks.auditCreate.mock.calls)).not.toContain('recursion');
    expect(result.text).not.toContain('recursion');
  });

  it('an OWNER may write too', async () => {
    const result = await call(OWNER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'A',
    });
    expect(parse(result)).toMatchObject({ letter_override: 'A', note_set: true });
    expect(gradeRows()).toHaveLength(1);
    expect(gradeRows()[0]).toMatchObject({ user_id: 'owner-x', role: 'OWNER' });
  });

  it('user A vs B: only the named student changes, and the row names them', async () => {
    await call(TEACHER, { classroom: 'org/x', student_id: STUDENT_B, staff_note: NOTE });
    expect(findRow('class-x', STUDENT_B, 'STUDENT')?.comment).toBe(NOTE);
    expect(findRow('class-x', STUDENT_A, 'STUDENT')).toMatchObject({
      letter_grade: 'B+',
      comment: 'older note',
    });
    expect(gradeRows().map(r => r.resource_id)).toEqual([STUDENT_B]);
  });

  it('clears both fields: null for the override, "" for the note', async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: null,
      staff_note: '',
    });
    expect(parse(result)).toMatchObject({
      letter_override: null,
      note_set: false,
      changed: ['letter_override', 'staff_note'],
    });
    expect(findRow('class-x', STUDENT_A, 'STUDENT')).toMatchObject({
      letter_grade: null,
      comment: '',
    });
    // Clearing needs no letter scale.
    expect(mocks.findLetters).not.toHaveBeenCalled();
    const [letterRow, noteRow] = gradeRows();
    expect(letterRow.data).toMatchObject({ letter_grade: null });
    expect(noteRow.data).toMatchObject({ cleared: true });
    expect(JSON.stringify(gradeRows())).not.toContain('older note');
  });

  it('writes only the field that changed, and a row for it alone', async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'B+', // already stored
      staff_note: 'a newer note',
    });
    expect(parse(result)).toMatchObject({ letter_override: 'B+', changed: ['staff_note'] });
    expect(mocks.updateInClassroom).toHaveBeenCalledWith(
      `m-class-x-${STUDENT_A}-STUDENT`,
      'class-x',
      { comment: 'a newer note' },
      { role: 'STUDENT' }
    );
    expect(gradeRows()).toHaveLength(1);
    expect(gradeRows()[0].data).toMatchObject({ cleared: false });
    expect(JSON.stringify(gradeRows())).not.toContain('newer');
  });

  it('a call that changes nothing writes nothing and records no row', async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'B+',
      staff_note: 'older note',
    });
    expect(parse(result)).toMatchObject({ letter_override: 'B+', note_set: true, changed: [] });
    // Clearing what is already empty is no change either (no note = "").
    await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_B,
      letter_override: null,
      staff_note: '',
    });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('answers audit_incomplete when a row cannot be written, the change kept', async () => {
    mocks.auditCreate.mockRejectedValue(new Error('database away'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_B,
      letter_override: 'A',
    });
    spy.mockRestore();
    expect(result.isError).toBeFalsy();
    expect(parse(result)).toMatchObject({ letter_override: 'A', audit_incomplete: true });
    expect(findRow('class-x', STUDENT_B, 'STUDENT')?.letter_grade).toBe('A');
  });

  it('refuses a teacher who is also enrolled setting their own override or note', async () => {
    const result = await call(viewer(TEACHER_STUDENT), {
      classroom: 'org/x',
      student_id: TEACHER_STUDENT,
      letter_override: 'A',
      staff_note: NOTE,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/your own/);
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(gradeRows()).toHaveLength(0);
    // Recorded as a refusal, with its reason.
    expect(
      mocks.auditCreate.mock.calls.some(
        ([r]) =>
          (r as { action?: string }).action === 'ACCESS_DENIED' &&
          (r as { data?: { reason?: string } }).data?.reason === 'self'
      )
    ).toBe(true);
  });

  it('writes the STUDENT membership of a teacher who is also enrolled, never their staff one', async () => {
    await call(OWNER, { classroom: 'org/x', student_id: TEACHER_STUDENT, letter_override: 'A' });
    expect(findRow('class-x', TEACHER_STUDENT, 'STUDENT')?.letter_grade).toBe('A');
    expect(findRow('class-x', TEACHER_STUDENT, 'TEACHER')?.letter_grade).toBeNull();
  });
});

// ─── Refusals ────────────────────────────────────────────────────────────────

describe('student_grade_update refusals', () => {
  it('classroom X vs Y: a student of another classroom answers like an unknown one', async () => {
    const foreign = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_Y,
      staff_note: NOTE,
    });
    const unknown = await call(TEACHER, {
      classroom: 'org/x',
      student_id: NOBODY,
      staff_note: NOTE,
    });
    expect(foreign.isError).toBe(true);
    expect(foreign.text).toBe(unknown.text);
    expect(foreign.text).toMatch(/Student not found in this classroom/);
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(findRow('class-y', STUDENT_Y, 'STUDENT')?.comment).toBeNull();
    expect(gradeRows()).toHaveLength(0);
  });

  it('a staff member is no target: only a STUDENT membership is', async () => {
    // An assistant of X, named by their user id.
    table.push(row('class-x', NOBODY, 'ASSISTANT'));
    const staff = await call(OWNER, {
      classroom: 'org/x',
      student_id: NOBODY,
      letter_override: 'A',
    });
    expect(staff.isError).toBe(true);
    expect(staff.text).toMatch(/Student not found in this classroom/);
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it('a teacher of Y cannot write in X, nor reach X through Y', async () => {
    const inX = await call(viewer('teacher-y'), {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'A',
    });
    expect(inX.isError).toBe(true);
    expect(inX.text).toMatch(/Not a member/);

    // In Y, X's student is not found, and nothing in X moves.
    const viaY = await call(viewer('teacher-y'), {
      classroom: 'org/y',
      student_id: STUDENT_A,
      letter_override: 'P',
    });
    expect(viaY.isError).toBe(true);
    expect(viaY.text).toMatch(/Student not found in this classroom/);
    expect(findRow('class-x', STUDENT_A, 'STUDENT')?.letter_grade).toBe('B+');
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it.each([
    ['an ASSISTANT', 'ta-x'],
    ['a STUDENT', STUDENT_B],
  ])('%s is refused', async (_label, userId) => {
    const result = await call(viewer(userId), {
      classroom: 'org/x',
      student_id: STUDENT_A,
      staff_note: NOTE,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Required role: OWNER or TEACHER/);
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(gradeRows()).toHaveLength(0);
  });

  it('Ask Moji role ceiling: a teacher in the assistant or student view is refused', async () => {
    // A teacher who is also enrolled, chatting from the student view.
    const studentView = await call(
      viewer(TEACHER_STUDENT, { clientId: ASK_MOJI_CLIENT_ID, roleCeiling: 'STUDENT' }),
      { classroom: 'org/x', student_id: STUDENT_A, letter_override: 'A' }
    );
    expect(studentView.isError).toBe(true);
    const assistantView = await call(
      viewer('teacher-x', { clientId: ASK_MOJI_CLIENT_ID, roleCeiling: 'ASSISTANT' }),
      { classroom: 'org/x', student_id: STUDENT_A, letter_override: 'A' }
    );
    expect(assistantView.isError).toBe(true);
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();

    // An owner in the teacher view still may, and is recorded as TEACHER.
    const teacherView = await call(
      viewer('owner-teacher', { clientId: ASK_MOJI_CLIENT_ID, roleCeiling: 'TEACHER' }),
      { classroom: 'org/x', student_id: STUDENT_A, letter_override: 'A' }
    );
    expect(teacherView.isError).toBeFalsy();
    expect(gradeRows()[0]).toMatchObject({ user_id: 'owner-teacher', role: 'TEACHER' });
  });

  it('a LOCKED classroom is read-only for a teacher; its owner may still write', async () => {
    classrooms = [{ ...CLASS_X, status: 'LOCKED' }, CLASS_Y];
    const teacher = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'A',
    });
    expect(teacher.isError).toBe(true);
    expect(teacher.text).toMatch(/read-only/);
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();

    const owner = await call(OWNER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'A',
    });
    expect(owner.isError).toBeFalsy();
    expect(findRow('class-x', STUDENT_A, 'STUDENT')?.letter_grade).toBe('A');
  });

  it("refuses a letter outside the classroom's scale and lists the scale", async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'A+',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/'A\+' is not one of this classroom's letter grades: A, A-, B\+/);
    // Exactly as written: case and spacing count.
    const lower = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'a-',
    });
    expect(lower.isError).toBe(true);
    // Another classroom's letter is not this one's.
    const foreignLetter = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'P',
    });
    expect(foreignLetter.isError).toBe(true);
    expect(mocks.findLetters).toHaveBeenCalledWith('class-x');
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(gradeRows()).toHaveLength(0);
  });

  it('refuses a letter where the classroom has no scale', async () => {
    LETTERS['class-none'] = [];
    classrooms = [{ id: 'class-none', slug: 'none', status: 'ACTIVE' }];
    table.push(row('class-none', 'teacher-x', 'TEACHER'), row('class-none', STUDENT_A, 'STUDENT'));
    const result = await call(TEACHER, {
      classroom: 'org/none',
      student_id: STUDENT_A,
      letter_override: 'A',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/no letter grades yet/);
  });

  it('a letter is refused before any write, even with a valid note beside it', async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'Z',
      staff_note: NOTE,
    });
    expect(result.isError).toBe(true);
    expect(findRow('class-x', STUDENT_A, 'STUDENT')?.comment).toBe('older note');
  });

  it('needs at least one field, and bounds the note', async () => {
    const neither = await call(TEACHER, { classroom: 'org/x', student_id: STUDENT_A });
    expect(neither.isError).toBe(true);
    expect(neither.text).toMatch(/Provide letter_override, staff_note, or both/);

    const long = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      staff_note: 'x'.repeat(STAFF_NOTE_MAX_CHARS + 1),
    });
    expect(long.isError).toBe(true);
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it('a membership gone between the read and the write is not found, and writes no row', async () => {
    mocks.updateInClassroom.mockResolvedValue(false);
    const result = await call(TEACHER, {
      classroom: 'org/x',
      student_id: STUDENT_A,
      letter_override: 'A',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Student not found in this classroom/);
    expect(gradeRows()).toHaveLength(0);
  });
});
