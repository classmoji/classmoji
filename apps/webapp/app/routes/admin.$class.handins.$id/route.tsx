import { useEffect, useState } from 'react';
import { Link, useFetcher, useSearchParams } from 'react-router';
import { Drawer, Input, Switch, Tooltip } from 'antd';
import dayjs from 'dayjs';
import { IconChevronLeft, IconDownload, IconFile } from '@tabler/icons-react';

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
 * matched by the service against the gated classroom. The service records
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
        return fail("You can't grade your own hand-in.", 403);
      case 'not_on_scale':
        return fail("That grade isn't on this classroom's scale.");
      case 'too_long':
        return fail(`Feedback can be at most ${SUBMISSION_FEEDBACK_MAX_LABEL} characters.`);
      default:
        return fail('Hand-in not found for this classroom.', 404);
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

const formatBytes = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 * 1024
      ? `${(n / 1024).toFixed(0)} KB`
      : `${(n / 1024 / 1024).toFixed(1)} MB`;

const Chip = ({
  tone,
  children,
}: {
  tone: 'grey' | 'green' | 'amber' | 'red';
  children: React.ReactNode;
}) => {
  const tones = {
    grey: 'bg-stone-500/15 text-ink-2',
    green: 'bg-mint-bg text-mint-ink',
    amber: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
    red: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  };
  return (
    <span
      className={`inline-flex items-center text-xs font-semibold px-2 py-0.5 rounded-full ${tones[tone]}`}
    >
      {children}
    </span>
  );
};

const HandInsPage = ({ loaderData }: Route.ComponentProps) => {
  const { classSlug, rolePrefix, assignment, rows, selected, scale, canGrade, canRelease } =
    loaderData;
  const [searchParams, setSearchParams] = useSearchParams();
  const fetcher = useFetcher<ActionResult>();
  const releaseFetcher = useFetcher<ActionResult>();
  const busy = fetcher.state !== 'idle';
  const [feedback, setFeedback] = useState(selected?.feedback ?? '');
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
  const deadlinePassed =
    assignment.studentDeadline != null && dayjs().isAfter(dayjs(assignment.studentDeadline));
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
            {handedIn} handed in · {graded} graded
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
        <div
          className={`text-sm ${message.ok ? 'text-mint-ink' : 'text-rose-600 dark:text-rose-400'}`}
          role="status"
        >
          {message.ok ? message.message : message.error}
        </div>
      )}

      <div className="rounded-2xl bg-panel ring-1 ring-line p-5 sm:p-6 min-h-[calc(100vh-10rem)]">
        {rows.length === 0 ? (
          <div className="py-12 text-center">
            <div className="font-medium text-ink-1">No students yet</div>
            <div className="text-sm text-ink-3">
              Hand-ins show here once students join the class.
            </div>
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-ink-3 border-b border-line">
                <th className="py-2 pr-4 font-medium">Student</th>
                <th className="py-2 pr-4 font-medium">Status</th>
                <th className="py-2 pr-4 font-medium hidden sm:table-cell">Handed in</th>
                <th className="py-2 pr-4 font-medium">Grade</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => {
                const s = row.submission;
                const status = !s ? (
                  deadlinePassed ? (
                    <Chip tone="red">Missing</Chip>
                  ) : (
                    <Chip tone="grey">Not handed in</Chip>
                  )
                ) : s.lateHours > 0 ? (
                  <Chip tone="amber">{s.lateHours}h late</Chip>
                ) : s.isLateOverride ? (
                  <Chip tone="grey">Late waived</Chip>
                ) : (
                  <Chip tone="green">Handed in</Chip>
                );
                return (
                  <tr
                    key={row.student.id}
                    className={`border-b border-line last:border-b-0 ${s ? 'cursor-pointer hover:bg-stone-50 dark:hover:bg-neutral-800/40' : ''}`}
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
        title={selected ? (selected.student.name ?? 'Hand-in') : ''}
      >
        {selected && (
          <div className="flex flex-col gap-5">
            <div className="text-sm text-ink-3">
              Handed in {fmt(selected.submittedAt)}
              {selected.submitCount > 1 ? ` (${selected.submitCount} times)` : ''}
              {selected.lateHours > 0 ? ` · ${selected.lateHours}h late` : ''}
            </div>

            <section>
              <h2 className="text-sm font-semibold text-ink-1 mb-2">Text</h2>
              {selected.body ? (
                <div className="whitespace-pre-wrap break-words rounded-lg bg-paper ring-1 ring-line p-3 text-sm text-ink-1">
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
                <ul className="flex flex-col gap-1.5">
                  {selected.files.map(f => (
                    <li key={f.id}>
                      <a
                        href={`/api/handin-file/${classSlug}/${f.id}`}
                        className="inline-flex items-center gap-2 text-sm text-ink-1 hover:underline"
                      >
                        <IconFile size={15} className="text-ink-3" />
                        {f.filename}
                        <span className="text-ink-3">{formatBytes(f.sizeBytes)}</span>
                        <IconDownload size={14} className="text-ink-3" />
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {selected.isOwn ? (
              <div className="text-sm text-ink-3">
                This is your own hand-in: someone else grades it.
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
                                ? 'ring-amber-500 bg-amber-500/15'
                                : 'ring-transparent hover:bg-stone-100 dark:hover:bg-neutral-800'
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
                    <Tooltip title="A waived hand-in loses no points for lateness.">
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
    </div>
  );
};

export default HandInsPage;
