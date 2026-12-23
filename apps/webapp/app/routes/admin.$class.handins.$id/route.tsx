import { useEffect, useState } from 'react';
import { Link, useFetcher, useSearchParams } from 'react-router';
import { Drawer, Input, Switch, Tooltip } from 'antd';
import dayjs from 'dayjs';
import { IconChevronLeft, IconDownload, IconEye } from '@tabler/icons-react';

import { ClassmojiService } from '@classmoji/services';
import { SUBMISSION_FEEDBACK_MAX_CHARS } from '@classmoji/utils';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';
import { requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { assertClassroomAccess, assertClassroomMutationAllowed } from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import { recordView } from '~/utils/viewAudit.server';
import { canMutate } from '~/utils/mutationRefusal.server';
import { navFromItem } from '~/utils/navFrom';
import { SUBMISSION_FEEDBACK_MAX_LABEL } from '~/utils/submissionFeedback';
import GradesReleasedControl, {
  type GradeReleaseChange,
} from '~/components/features/grading/GradesReleasedControl';
import Emoji from '~/components/ui/display/Emoji';
import { formatBytes } from '~/components/features/media/mediaUploadOptions';
import HandInFileViewer, {
  type ViewableFile,
} from '~/components/features/handins/HandInFileViewer';
import FileTypeIcon from '~/components/features/handins/FileTypeIcon';
import { previewKind } from '~/components/features/handins/filePreview';
import type { Route } from './+types/route';

/**
 * A hand-in assignment's grading screen (SUBMISSION): every current student
 * with their hand-in, and, with `?s=<hand-in id>`, one hand-in in a panel to
 * read, download, grade on the classroom's scale and write feedback on.
 * Served under /admin, /teacher and /assistant (re-exported).
 *
 * Who: the teaching team (owner, teacher, assistant) reads and grades;
 * releasing the grades is owner and teacher, as on a repository assignment.
 * Nobody grades their own hand-in (a staff member also enrolled), and nothing
 * is written while viewing as someone else or in a classroom read-only for
 * the caller. Every load writes one VIEW row (other students' work); each
 * change is recorded by the hand-in service.
 */
export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
  const classSlug = params.class!;
  const gate = await requireClassroomTeachingTeam(request, classSlug, {
    resourceType: 'ASSIGNMENT',
    action: 'view_handins',
  });
  const { classroom, userId, membership, impersonatedBy } = gate;

  const listed = await ClassmojiService.assignmentSubmission.listForStaff({
    classroomId: classroom.id,
    assignmentId: params.id!,
    viewerId: userId,
  });
  if (!listed) throw new Response('Assignment not found', { status: 404 });

  const selectedId = url.searchParams.get('s');
  const detail = selectedId
    ? await ClassmojiService.assignmentSubmission.findForStaff({
        classroomId: classroom.id,
        submissionId: selectedId,
        viewerId: userId,
      })
    : null;
  // Only a hand-in of this assignment opens here.
  const selected = detail && detail.assignmentId === listed.assignment.id ? detail : null;

  await recordView(request, gate, {
    resourceType: 'ASSIGNMENT_SUBMISSION',
    resourceId: selected?.id ?? null,
    tool: selected ? 'web:handins.submission' : 'web:handins.view',
    data: {
      assignment_id: listed.assignment.id,
      count: listed.rows.filter(r => r.submission).length,
    },
  });

  const scale = await ClassmojiService.emojiMapping.findScaleByClassroomId(classroom.id);
  const rolePrefix = url.pathname.split('/')[1] || 'admin';
  const navFrom = navFromItem(url.search);
  const role = membership?.role ?? null;
  const writable = canMutate(classroom, role) && !impersonatedBy;

  return {
    rolePrefix,
    classSlug,
    backLabel: navFrom?.label ?? 'Modules',
    backTo: navFrom
      ? `/${rolePrefix}/${classSlug}${navFrom.link}`
      : `/${rolePrefix}/${classSlug}/modules`,
    assignment: {
      id: listed.assignment.id,
      title: listed.assignment.title,
      studentDeadline: listed.assignment.student_deadline,
      gradesReleased: listed.assignment.grades_released,
      isPublished: listed.assignment.is_published,
    },
    rows: listed.rows,
    selected,
    // Best first, as a picker shows a scale.
    scale: Object.entries(scale)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([emoji]) => emoji),
    canGrade: writable,
    canRelease: writable && (role === 'OWNER' || role === 'TEACHER'),
  };
};

const OWNER_TEACHER_INTENTS = new Set(['release']);

type ActionResult = { ok: true; message: string } | { ok: false; error: string };

const fail = (error: string, status = 400) =>
  Response.json({ ok: false, error } satisfies ActionResult, { status });

/**
 * The grading writes, one intent each (`?/grade`, `?/feedback`,
 * `?/lateOverride`, `?/release`). The hand-in comes from the body's id only,
 * matched by the service against the gated classroom and this page's
 * assignment (a hand-in of another assignment answers as missing). The service records
 * each change for the actor; the route writes no row of its own.
 */
export const action = async ({ params, request, url }: Route.ActionArgs) => {
  const classSlug = params.class!;
  const intent = [...url.searchParams.keys()].find(k => k.startsWith('/'))?.slice(1) ?? '';
  // Releasing grades is the one intent owner and teacher only.
  const releasing = OWNER_TEACHER_INTENTS.has(intent);
  const gate = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    // Releasing grades is owner and teacher, as on a repository assignment.
    allowedRoles: releasing ? ['OWNER', 'TEACHER'] : ['OWNER', 'TEACHER', 'ASSISTANT'],
    resourceType: 'ASSIGNMENT_SUBMISSION',
    attemptedAction: releasing ? 'release_handin_grades' : 'grade_handin',
    metadata: { assignment_id: params.id ?? null },
  });
  const { userId, classroom, membership } = gate;
  const caller = {
    userId,
    classroom,
    role: membership?.role,
    impersonatedBy: gate.impersonatedBy ?? null,
  };
  await recordMutationRefusal(request, caller, 'web:handins');
  assertClassroomMutationAllowed({
    status: classroom.status,
    role: membership!.role,
  });

  // A grade and its feedback are read by the student under the grader's name.
  if (gate.impersonatedBy) {
    await recordRefusal(request, caller, {
      tool: 'web:handins',
      reason: 'impersonating',
    });
    return fail("Grading isn't available while viewing as another user.", 403);
  }

  const data = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!data) return fail('Invalid request.');

  const refused = async (reason: string): Promise<Response> => {
    switch (reason) {
      case 'self':
        await recordRefusal(request, caller, {
          tool: 'web:handins',
          reason: 'self',
        });
        return fail("You can't grade your own submission.", 403);
      case 'not_on_scale':
        return fail("That grade isn't on this classroom's scale.");
      case 'too_long':
        return fail(`Feedback can be at most ${SUBMISSION_FEEDBACK_MAX_LABEL} characters.`);
      default:
        return fail('Submission not found for this classroom.', 404);
    }
  };
  const submissionId = typeof data.submissionId === 'string' ? data.submissionId : '';

  switch (intent) {
    case 'grade': {
      const emoji = data.emoji === null ? null : typeof data.emoji === 'string' ? data.emoji : '';
      if (emoji === '') return fail('Pick a grade.');
      const result = await ClassmojiService.assignmentSubmission.setGrade({
        classroomId: classroom.id,
        submissionId,
        assignmentId: params.id!,
        graderId: userId,
        emoji,
        actor: await auditActor(request, gate, 'web:handins.grade'),
      });
      if (!result.ok) return refused(result.reason);
      return {
        ok: true,
        message: emoji === null ? 'Grade removed' : 'Graded',
      } satisfies ActionResult;
    }
    case 'feedback': {
      if (typeof data.feedback !== 'string') return fail('Feedback must be text.');
      const result = await ClassmojiService.assignmentSubmission.setFeedback({
        classroomId: classroom.id,
        submissionId,
        assignmentId: params.id!,
        authorId: userId,
        text: data.feedback,
        actor: await auditActor(request, gate, 'web:handins.feedback'),
      });
      if (!result.ok) return refused(result.reason);
      return { ok: true, message: 'Feedback saved' } satisfies ActionResult;
    }
    case 'lateOverride': {
      if (typeof data.value !== 'boolean') return fail('Invalid request.');
      const result = await ClassmojiService.assignmentSubmission.setLateOverride({
        classroomId: classroom.id,
        submissionId,
        assignmentId: params.id!,
        callerId: userId,
        value: data.value,
        actor: await auditActor(request, gate, 'web:handins.late_override'),
      });
      if (!result.ok) return refused(result.reason);
      return {
        ok: true,
        message: data.value ? 'Late penalty waived' : 'Late penalty restored',
      } satisfies ActionResult;
    }
    case 'release': {
      // The assignment must be a hand-in of this classroom.
      const assignment = await ClassmojiService.assignment.findByIdInClassroom(
        params.id!,
        classroom.id
      );
      if (!assignment || assignment.type !== 'SUBMISSION') {
        return fail('Assignment not found for this classroom.', 404);
      }
      const released = data.grades_released === true;
      await ClassmojiService.assignment.setGradesReleased({
        assignmentId: assignment.id,
        classroomId: classroom.id,
        released,
        emailStudents: data.email_students !== false,
        actor: await auditActor(request, gate, 'web:handins.release'),
      });
      return {
        ok: true,
        message: released ? 'Grades released to students' : 'Grades hidden from students',
      } satisfies ActionResult;
    }
    default:
      return fail('Unknown action.');
  }
};

const fmt = (value: string | Date | null | undefined) =>
  value ? dayjs(value).format('MMM D, h:mm A') : null;

/** A status chip: the shared `.chip` styles (ui-components), in the sentence case of the table. */
const CHIP = {
  grey: 'chip chip-upcoming',
  green: 'chip chip-done normal-case tracking-normal font-medium',
  amber: 'chip chip-submitted',
  red: 'chip chip-late normal-case tracking-normal font-medium',
} as const;

const HandInsPage = ({ loaderData }: Route.ComponentProps) => {
  const { classSlug, rolePrefix, assignment, rows, selected, scale, canGrade, canRelease } =
    loaderData;
  const [searchParams, setSearchParams] = useSearchParams();
  const fetcher = useFetcher<ActionResult>();
  const releaseFetcher = useFetcher<ActionResult>();
  const busy = fetcher.state !== 'idle';
  const [feedback, setFeedback] = useState(selected?.feedback ?? '');
  const [viewing, setViewing] = useState<ViewableFile | null>(null);
  useEffect(() => setFeedback(selected?.feedback ?? ''), [selected?.id, selected?.feedback]);

  const post = (intent: string, body: Record<string, unknown>, which = fetcher) =>
    which.submit(JSON.stringify(body), {
      method: 'post',
      action: `/${rolePrefix}/${classSlug}/handins/${assignment.id}?/${intent}`,
      encType: 'application/json',
    });
  const open = (id: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (id) next.set('s', id);
    else next.delete('s');
    setSearchParams(next, { preventScrollReset: true });
  };
  const handedIn = rows.filter(r => r.submission).length;
  const graded = rows.filter(r => r.submission?.gradeEmoji).length;
  const message = fetcher.data ?? releaseFetcher.data;

  return (
    <div className="flex flex-col gap-4">
      <Link
        to={loaderData.backTo}
        className="inline-flex items-center gap-1 text-sm text-ink-3 hover:text-ink-1 w-fit"
      >
        <IconChevronLeft size={16} /> {loaderData.backLabel}
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold text-ink-1 truncate">{assignment.title}</h1>
        <div className="flex items-center gap-3 text-sm text-ink-3">
          <span>
            {handedIn} submitted · {graded} graded
            {assignment.studentDeadline ? ` · due ${fmt(assignment.studentDeadline)}` : ''}
          </span>
          {canRelease && (
            <GradesReleasedControl
              released={assignment.gradesReleased}
              onChange={({ released, emailStudents }: GradeReleaseChange) =>
                post(
                  'release',
                  { grades_released: released, email_students: emailStudents },
                  releaseFetcher
                )
              }
            />
          )}
        </div>
      </div>
      {message && (
        <div className={`text-sm ${message.ok ? 'text-mint-ink' : 'text-rose-ink'}`} role="status">
          {message.ok ? message.message : message.error}
        </div>
      )}

      <div className="rounded-2xl bg-panel ring-1 ring-line p-5 sm:p-6 min-h-[calc(100vh-10rem)]">
        {rows.length === 0 ? (
          <div className="py-12 text-center">
            <div className="font-medium text-ink-1">No students yet</div>
            <div className="text-sm text-ink-3">
              Submissions show here once students join the class.
            </div>
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-ink-3 border-b border-line">
                <th className="py-2 pr-4 font-medium">Student</th>
                <th className="py-2 pr-4 font-medium">Status</th>
                <th className="py-2 pr-4 font-medium hidden sm:table-cell">Submitted</th>
                <th className="py-2 pr-4 font-medium">Grade</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => {
                const s = row.submission;
                // Missing once this student's own due date (the deadline plus
                // the hours they bought) has passed, as their grade counts it.
                const pastDue = row.dueAt != null && dayjs().isAfter(dayjs(row.dueAt));
                const status = !s ? (
                  pastDue ? (
                    <span className={CHIP.red}>Missing</span>
                  ) : (
                    <span className={CHIP.grey}>Not submitted</span>
                  )
                ) : s.lateHours > 0 ? (
                  <span className={CHIP.amber}>{s.lateHours}h late</span>
                ) : s.isLateOverride ? (
                  <span className={CHIP.grey}>Late waived</span>
                ) : (
                  <span className={CHIP.green}>Submitted</span>
                );
                return (
                  <tr
                    key={row.student.id}
                    className={`border-b border-line last:border-b-0 ${s ? 'cursor-pointer hover:bg-panel-hover' : ''}`}
                    onClick={s ? () => open(s.id) : undefined}
                  >
                    <td className="py-2.5 pr-4 text-ink-1">
                      {row.student.name ?? 'Unnamed student'}
                      {row.isOwn && <span className="ml-2 text-xs text-ink-3">(you)</span>}
                    </td>
                    <td className="py-2.5 pr-4">{status}</td>
                    <td className="py-2.5 pr-4 text-ink-3 hidden sm:table-cell">
                      {s
                        ? `${fmt(s.submittedAt)}${s.fileCount ? ` · ${s.fileCount} file${s.fileCount === 1 ? '' : 's'}` : ''}`
                        : '–'}
                    </td>
                    <td className="py-2.5 pr-4">
                      {s?.gradeEmoji ? (
                        <Emoji emoji={s.gradeEmoji} fontSize={18} />
                      ) : s ? (
                        <span className="text-ink-3">{s.withheld ? 'Hidden' : 'To grade'}</span>
                      ) : (
                        <span className="text-ink-4">–</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <Drawer
        open={Boolean(selected)}
        onClose={() => open(null)}
        placement="right"
        size="min(100vw, 640px)"
        title={selected ? (selected.student.name ?? 'Submission') : ''}
      >
        {selected && (
          <div className="flex flex-col gap-5">
            <div className="text-sm text-ink-3">
              Submitted {fmt(selected.submittedAt)}
              {selected.submitCount > 1 ? ` (${selected.submitCount} times)` : ''}
              {selected.lateHours > 0 ? ` · ${selected.lateHours}h late` : ''}
            </div>

            <section>
              <h2 className="text-sm font-semibold text-ink-1 mb-2">Text</h2>
              {selected.body ? (
                <div className="whitespace-pre-wrap break-words rounded-lg ring-1 ring-line p-3 text-sm text-ink-1">
                  {selected.body}
                </div>
              ) : (
                <div className="text-sm text-ink-3">No text.</div>
              )}
            </section>

            <section>
              <h2 className="text-sm font-semibold text-ink-1 mb-2">Files</h2>
              {selected.files.length === 0 ? (
                <div className="text-sm text-ink-3">No files.</div>
              ) : (
                <ul className="flex flex-col gap-2">
                  {selected.files.map(f => (
                    <li
                      key={f.id}
                      className="flex items-center gap-3 rounded-lg ring-1 ring-line px-3 py-2 text-sm"
                    >
                      <FileTypeIcon name={f.filename} />
                      <span className="min-w-0 flex-1 truncate font-medium text-ink-1">
                        {f.filename}
                      </span>
                      <span className="text-xs text-ink-3 shrink-0">
                        {formatBytes(f.sizeBytes)}
                      </span>
                      {previewKind(f.filename) !== 'none' && (
                        <button
                          type="button"
                          className="inline-flex shrink-0 items-center gap-1 text-ink-2 hover:text-ink-1"
                          onClick={() => setViewing(f)}
                        >
                          <IconEye size={16} /> View
                        </button>
                      )}
                      <a
                        href={`/api/handin-file/${classSlug}/${f.id}`}
                        className="shrink-0 text-ink-3 hover:text-ink-1"
                        aria-label={`Download ${f.filename}`}
                      >
                        <IconDownload size={16} />
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {selected.isOwn ? (
              <div className="text-sm text-ink-3">
                This is your own submission: someone else grades it.
              </div>
            ) : (
              <>
                <section>
                  <h2 className="text-sm font-semibold text-ink-1 mb-2">Grade</h2>
                  {scale.length === 0 ? (
                    <div className="text-sm text-ink-3">
                      This classroom has no grading scale yet. Set one in Settings.
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {scale.map(emoji => {
                        const isSelected = selected.gradeEmoji === emoji;
                        return (
                          <button
                            key={emoji}
                            type="button"
                            disabled={!canGrade || busy}
                            aria-pressed={isSelected}
                            onClick={() =>
                              post('grade', {
                                submissionId: selected.id,
                                emoji: isSelected ? null : emoji,
                              })
                            }
                            className={`px-2 py-1 rounded-md ring-1 disabled:cursor-not-allowed disabled:opacity-50 ${
                              isSelected
                                ? 'ring-amber-bord bg-amber-bg'
                                : 'ring-transparent hover:bg-panel-hover'
                            }`}
                          >
                            <Emoji emoji={emoji} />
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {selected.gradedBy && (
                    <div className="mt-1 text-xs text-ink-3">
                      By {selected.gradedBy.name ?? 'a grader'} · {fmt(selected.gradedAt)}
                    </div>
                  )}
                </section>

                <section>
                  <h2 className="text-sm font-semibold text-ink-1 mb-2">Feedback</h2>
                  <Input.TextArea
                    rows={5}
                    value={feedback}
                    maxLength={SUBMISSION_FEEDBACK_MAX_CHARS}
                    disabled={!canGrade}
                    onChange={e => setFeedback(e.target.value)}
                    placeholder="Students read this once grades are released."
                  />
                  <div className="mt-2 flex items-center justify-between">
                    <span className="text-xs text-ink-3">
                      {selected.feedbackBy
                        ? `Last edited by ${selected.feedbackBy.name ?? 'a grader'} · ${fmt(selected.feedbackAt)}`
                        : ''}
                    </span>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!canGrade || busy || feedback === (selected.feedback ?? '')}
                      onClick={() =>
                        post('feedback', {
                          submissionId: selected.id,
                          feedback,
                        })
                      }
                    >
                      Save feedback
                    </button>
                  </div>
                </section>

                {assignment.studentDeadline && (
                  <section className="flex items-center gap-2 text-sm text-ink-2">
                    <Tooltip title="A waived submission loses no points for lateness.">
                      <Switch
                        size="small"
                        checked={selected.isLateOverride}
                        disabled={!canGrade || busy}
                        onChange={value =>
                          post('lateOverride', {
                            submissionId: selected.id,
                            value,
                          })
                        }
                      />
                    </Tooltip>
                    Waive the late penalty
                  </section>
                )}
              </>
            )}
          </div>
        )}
      </Drawer>
      <HandInFileViewer classSlug={classSlug} file={viewing} onClose={() => setViewing(null)} />
    </div>
  );
};

export default HandInsPage;
