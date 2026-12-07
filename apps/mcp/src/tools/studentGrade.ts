/**
 * student_grade_update — set a student's letter-grade override and the private
 * staff note about them (ClassroomMembership.letter_grade / .comment).
 *
 * Tier: OWNER and TEACHER, the web's: the gradebook (admin.$class.grades, its
 * per-row "Student Performance Feedback" modal) and the student report
 * (admin.$class.students_.$login, intents `update-letter-grade` and
 * `update-comment`) are both gated by requireClassroomStaff (OWNER | TEACHER)
 * and re-exported under /teacher. Not ASSISTANT, not STUDENT. The registry
 * applies the role gate, Ask Moji's role ceiling and the mutation rule (a
 * LOCKED classroom is read-only for non-owners), as for every write.
 *
 * S1: the target is the STUDENT membership of `student_id` in the ctx
 * classroom (the role filter matters: a staff member who is also enrolled must
 * never have their staff membership written), and the write is bound to that
 * classroom and to the STUDENT role (classroomMembership.updateInClassroom).
 * A user who is no student here, whether unknown or enrolled elsewhere, gets
 * the same not_found. A user id is no row of another classroom, so there is
 * no foreign row to tell apart (as for token_grant): `scopedNotFound`.
 *
 * A letter must be one of the classroom's own letter grades, exactly as
 * written there (`isLetterOverrideAllowed`, the rule every surface applies);
 * null clears the override. An empty note clears the note.
 *
 * Audit: one GRADES / UPDATE row per field that changed, written after the
 * save, on the student (`resource_id` = their user id, `membership_id` beside
 * it), in the shapes the web's student report writes: the override with its
 * new value (`letter_grade`), the note with `cleared` only, never its text. A
 * call that changes nothing writes nothing.
 */

import { ClassmojiService } from '@classmoji/services';
import { STAFF_NOTE_MAX_CHARS, isLetterOverrideAllowed } from '@classmoji/utils';
import { uuidString } from '@classmoji/utils/zod-formats';
import { z } from 'zod';
import { ToolError } from '../mcp/errors.ts';
import type { ToolDefinition } from '../mcp/registry.ts';
import { ok, OWNER_TEACHER, requireClassroomCtx, scopedNotFound, writeAudit } from './shared.ts';

// The one bound every surface applies to the note (re-exported for the tests).
export { STAFF_NOTE_MAX_CHARS };

const TOOL = 'student_grade_update';

interface StudentGradeUpdateArgs {
  classroom: string;
  student_id: string;
  letter_override?: string | null;
  staff_note?: string;
}

/** A stored note: none and an empty one are the same "no note". */
const storedNote = (comment: string | null | undefined): string => comment ?? '';

export const studentGradeUpdateTool: ToolDefinition<StudentGradeUpdateArgs> = {
  name: 'student_grade_update',
  // Overwrites the previous note (gone for good) and changes the final letter
  // a student sees, so a client asks first. Repeating a call changes nothing.
  annotations: { destructive: true, idempotent: true, openWorld: false },
  title: "Set a student's letter override and staff note",
  description:
    "Sets one student's letter-grade override and/or the private staff note about them, as the " +
    "gradebook's feedback modal and the student report do. Owner and teacher only. Give at least " +
    "one of letter_override and staff_note. letter_override must be one of the classroom's " +
    'letter grades exactly as written (any other is refused with the list); null clears it. ' +
    'The override replaces the computed letter in the gradebook, and is what the ' +
    'student sees as their final letter once the owner releases final grades. staff_note is ' +
    'staff-only and never shown to students; an empty string clears it; it replaces the ' +
    'previous note. get_roster returns both, as letter_grade and comment. Returns the stored ' +
    'override and whether a note is set, never the note itself.',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    student_id: uuidString().describe('User id of the student (from get_roster)'),
    letter_override: z
      .string()
      .min(1)
      .max(32)
      .nullable()
      .optional()
      .describe("A letter of the classroom's scale, e.g. 'A-'; null clears the override"),
    staff_note: z
      .string()
      .max(STAFF_NOTE_MAX_CHARS)
      .optional()
      .describe(`Private staff note (at most ${STAFF_NOTE_MAX_CHARS} characters); "" clears it`),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const { classroomId } = classroom;

    if (args.letter_override === undefined && args.staff_note === undefined) {
      throw new ToolError('invalid_params', 'Provide letter_override, staff_note, or both');
    }

    // Nobody sets their own final letter or reads/writes the note about
    // themselves (someone who is both staff and a student here), as nobody
    // waives their own late penalty.
    if (
      args.student_id === ctx.viewer.userId &&
      !(await ClassmojiService.classroomMembership.isTestStudent(classroomId, ctx.viewer.userId))
    ) {
      throw new ToolError(
        'forbidden',
        'You cannot set your own letter override or staff note',
        undefined,
        undefined,
        { refusal: 'self' }
      );
    }

    // The target: this user's STUDENT membership in THIS classroom, nothing
    // else. Unknown and enrolled-elsewhere get the same answer.
    const membership = await ClassmojiService.classroomMembership.findByClassroomAndUser(
      classroomId,
      args.student_id,
      ['STUDENT']
    );
    if (!membership) throw scopedNotFound('Student');

    const letter = args.letter_override;
    if (letter !== undefined && letter !== null) {
      const mappings = await ClassmojiService.letterGradeMapping.findByClassroomId(classroomId);
      if (!isLetterOverrideAllowed(letter, mappings)) {
        const letters = mappings.map(m => m.letter_grade);
        throw new ToolError(
          'invalid_params',
          letters.length > 0
            ? `'${letter}' is not one of this classroom's letter grades: ${letters.join(', ')}`
            : 'This classroom has no letter grades yet; add them with letter_grade_mapping_upsert'
        );
      }
    }

    // Only the fields that differ from what is stored are written, and only
    // those get a row.
    const updates: { letter_grade?: string | null; comment?: string } = {};
    if (letter !== undefined && letter !== (membership.letter_grade ?? null)) {
      updates.letter_grade = letter;
    }
    if (args.staff_note !== undefined && args.staff_note !== storedNote(membership.comment)) {
      updates.comment = args.staff_note;
    }

    if (Object.keys(updates).length > 0) {
      // Bound to the classroom and to a STUDENT row, as the lookup was.
      const updated = await ClassmojiService.classroomMembership.updateInClassroom(
        membership.id,
        classroomId,
        updates,
        { role: 'STUDENT' }
      );
      // The membership went between the read and the write.
      if (!updated) throw scopedNotFound('Student');

      if (updates.letter_grade !== undefined) {
        await writeAudit(ctx, {
          resource_type: 'GRADES',
          resource_id: args.student_id,
          action: 'UPDATE',
          data: { tool: TOOL, membership_id: membership.id, letter_grade: updates.letter_grade },
        });
      }
      if (updates.comment !== undefined) {
        // The note's text is private: the row says who changed it and when.
        await writeAudit(ctx, {
          resource_type: 'GRADES',
          resource_id: args.student_id,
          action: 'UPDATE',
          data: { tool: TOOL, membership_id: membership.id, cleared: updates.comment === '' },
        });
      }
    }

    const letterNow =
      updates.letter_grade !== undefined ? updates.letter_grade : (membership.letter_grade ?? null);
    const noteNow =
      updates.comment !== undefined ? updates.comment : storedNote(membership.comment);

    return ok({
      success: true,
      student_id: args.student_id,
      letter_override: letterNow,
      note_set: noteNow !== '',
      changed: Object.keys(updates).map(field =>
        field === 'letter_grade' ? 'letter_override' : 'staff_note'
      ),
    });
  },
};
