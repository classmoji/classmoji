import { useEffect, useRef, useState } from 'react';
import { Link, redirect, useFetcher } from 'react-router';
import { Input } from 'antd';
import dayjs from 'dayjs';
import { IconChevronLeft, IconDownload, IconFile, IconX } from '@tabler/icons-react';

import { ClassmojiService } from '@classmoji/services';
import {
  HANDIN_FILE_MAX_BYTES,
  HANDIN_MAX_FILES,
  HANDIN_REQUEST_MAX_BYTES,
  HANDIN_TEXT_MAX_CHARS,
  FILE_UPLOADS_UNAVAILABLE_MESSAGE,
  studentsWithoutGit,
} from '@classmoji/utils';
import { UploadTooLargeError, readLimitedFormData } from '@classmoji/utils/upload-limit';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';
import { assertClassroomMutationAllowed, requireStudentAccess } from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import { canMutate } from '~/utils/mutationRefusal.server';
import { navFromItem } from '~/utils/navFrom';
import { courseworkMaterials } from '~/utils/courseworkMaterials.server';
import CourseworkMaterials from '~/components/features/assignments/CourseworkMaterials';
import Emoji from '~/components/ui/display/Emoji';
import { formatBytes } from '~/components/features/media/mediaUploadOptions';
import type { Route } from './+types/route';

/**
 * A student's hand-in page (a SUBMISSION assignment): the instructions, their
 * own hand-in (text and files), and, once the assignment's grades are
 * released, their grade and feedback. They hand in, or hand in again, until
 * it is graded; after the due date (plus the hours bought) it is taken and
 * marked late.
 *
 * Who: the student gate (STUDENT; a staff member also enrolled reaches it
 * through their STUDENT membership). Only an assignment of this classroom
 * open to students: anything else (another classroom's id, a draft, one not
 * open yet) goes back to the Assignments list, as a hidden row answers
 * everywhere, so no instructions leak before release. Handing in needs an
 * accepted invite and a classroom that takes the student's changes, and is
 * refused while viewing as the student. Their own data: no VIEW row; each
 * hand-in is recorded by the hand-in service.
 */
export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
  const classSlug = params.class!;
  const gate = await requireStudentAccess(request, classSlug, {
    resourceType: 'STUDENT_ASSIGNMENTS',
    action: 'view_handin',
  });
  const { userId, classroom, membership, impersonatedBy } = gate;
  const own = await ClassmojiService.assignmentSubmission.findOwn({
    classroomId: classroom.id,
    assignmentId: params.id!,
    studentId: userId,
  });
  if (!own) {
    throw redirect(
      `/student/${classSlug}/assignments?assignment=${encodeURIComponent(params.id!)}`
    );
  }
  const [accepted, materials] = await Promise.all([
    ClassmojiService.assignmentSubmission.isAcceptedStudent(classroom.id, userId),
    ClassmojiService.studentCoursework.linkedMaterials(classroom.id, [own.assignment.id]),
  ]);
  const navFrom = navFromItem(url.search);
  const frozen = own.submission?.frozen === true;
  // A pending student accepts on their Classmoji classes page where students
  // need no git account, on the git host's invitation otherwise.
  const pendingNoGit = !accepted && studentsWithoutGit(classroom);
  return {
    classSlug,
    backLabel: navFrom?.label ?? 'Assignments',
    backTo: navFrom ? `/student/${classSlug}${navFrom.link}` : `/student/${classSlug}/assignments`,
    own,
    materials: courseworkMaterials(materials.get(own.assignment.id), classSlug),
    canSubmit: accepted && canMutate(classroom, membership?.role) && !impersonatedBy && !frozen,
    whyNot: impersonatedBy
      ? 'Handing in is not available while viewing as this student.'
      : !accepted
        ? pendingNoGit
          ? PENDING_ACCEPT
          : REFUSALS.not_student
        : frozen
          ? REFUSALS.graded
          : !canMutate(classroom, membership?.role)
            ? 'This classroom is read-only right now.'
            : null,
    // Where a pending student who needs no git account accepts their invite.
    acceptLink: pendingNoGit ? '/select-organization' : null,
    // No media bucket on this deployment: text only.
    filesAvailable: ClassmojiService.assignmentSubmission.handInFilesAvailable(),
  };
};

type ActionResult = { ok: true; message: string } | { ok: false; error: string };

const PENDING_ACCEPT = 'Accept your invitation on your classes page to hand in work.';

const REFUSALS: Record<string, string> = {
  not_found: 'This assignment is not open for hand-ins.',
  not_student: 'Accept your class invitation to hand in work.',
  // Neutral: before grades are released a student is not told it is graded.
  graded: 'This hand-in can no longer change. Ask your instructor if you need to update it.',
  empty: 'Add some text or a file to hand in.',
  too_long: `The text can be at most ${HANDIN_TEXT_MAX_CHARS.toLocaleString('en-US')} characters.`,
  too_many_files: `A hand-in can carry at most ${HANDIN_MAX_FILES} files.`,
  file_too_large: `Each file must be between 1 byte and ${HANDIN_FILE_MAX_BYTES / 1024 / 1024} MB.`,
  classroom_full:
    "This class's hand-ins have reached their storage limit. Ask your instructor, or hand in text instead.",
  storage_not_configured: `${FILE_UPLOADS_UNAVAILABLE_MESSAGE} Hand in text instead.`,
};

/** The students with a hand-in being stored by this process. */
const handingIn = new Set<string>();

/**
 * Hand in (or again): the text, the ids of the files to keep, and new files,
 * read as multipart after the gate, capped as it streams. The student is the
 * session user, never an id from the body; the service scopes the rest.
 */
export const action = async ({ params, request }: Route.ActionArgs) => {
  const classSlug = params.class!;
  const gate = await requireStudentAccess(request, classSlug, {
    resourceType: 'STUDENT_ASSIGNMENTS',
    action: 'hand_in',
  });
  const { userId, classroom, membership } = gate;
  const caller = {
    userId,
    classroom,
    role: membership?.role,
    impersonatedBy: gate.impersonatedBy ?? null,
  };
  await recordMutationRefusal(request, caller, 'web:handins.submit');
  assertClassroomMutationAllowed({
    status: classroom.status,
    role: membership!.role,
  });
  if (gate.impersonatedBy) {
    await recordRefusal(request, caller, {
      tool: 'web:handins.submit',
      reason: 'impersonating',
    });
    return Response.json(
      {
        ok: false,
        error: 'Handing in is not available while viewing as this student.',
      },
      { status: 403 }
    );
  }

  // One hand-in at a time per student on this server: each holds its files in
  // memory and a database connection while they are stored.
  if (handingIn.has(userId)) {
    return Response.json(
      { ok: false, error: 'Your last hand-in is still being saved. Try again in a moment.' },
      { status: 429 }
    );
  }
  handingIn.add(userId);
  try {
    let form: FormData;
    try {
      form = await readLimitedFormData(request, HANDIN_REQUEST_MAX_BYTES);
    } catch (error: unknown) {
      if (error instanceof UploadTooLargeError) {
        return Response.json({ ok: false, error: REFUSALS.file_too_large }, { status: 413 });
      }
      throw error;
    }
    const body = form.get('body');
    const keepFileIds = form.getAll('keep').filter((v): v is string => typeof v === 'string');
    const uploads = form
      .getAll('files')
      .filter((v): v is File => typeof v !== 'string' && v.size > 0);
    if (uploads.length > HANDIN_MAX_FILES) {
      return Response.json({ ok: false, error: REFUSALS.too_many_files }, { status: 400 });
    }
    if (uploads.some(f => f.size > HANDIN_FILE_MAX_BYTES)) {
      return Response.json({ ok: false, error: REFUSALS.file_too_large }, { status: 400 });
    }
    const newFiles = await Promise.all(
      uploads.map(async f => ({
        filename: f.name,
        contentType: f.type,
        bytes: new Uint8Array(await f.arrayBuffer()),
      }))
    );

    const result = await ClassmojiService.assignmentSubmission.submitOwn({
      classroomId: classroom.id,
      assignmentId: params.id!,
      studentId: userId,
      body: typeof body === 'string' ? body : '',
      keepFileIds,
      newFiles,
      actor: await auditActor(request, gate, 'web:handins.submit'),
    });
    if (!result.ok) {
      const status =
        result.reason === 'not_found'
          ? 404
          : result.reason === 'graded'
            ? 409
            : result.reason === 'classroom_full'
              ? 413
              : result.reason === 'storage_not_configured'
                ? 503
                : 400;
      const error =
        result.reason === 'not_student' && studentsWithoutGit(classroom)
          ? PENDING_ACCEPT
          : (REFUSALS[result.reason] ?? 'Could not hand in.');
      return Response.json(
        {
          ok: false,
          error,
        } satisfies ActionResult,
        { status }
      );
    }
    return {
      ok: true,
      message: result.lateHours > 0 ? `Handed in, ${result.lateHours}h late` : 'Handed in',
    } satisfies ActionResult;
  } finally {
    handingIn.delete(userId);
  }
};

const fmt = (value: string | Date | null | undefined) =>
  value ? dayjs(value).format('ddd MMM D, h:mm A') : null;

const HandInPage = ({ loaderData }: Route.ComponentProps) => {
  const { classSlug, own, materials, canSubmit, whyNot, acceptLink, filesAvailable } = loaderData;
  const { assignment, submission } = own;
  const fetcher = useFetcher<ActionResult>();
  const busy = fetcher.state !== 'idle';
  const [text, setText] = useState(submission?.body ?? '');
  const [keep, setKeep] = useState<string[]>(submission?.files.map(f => f.id) ?? []);
  const [picked, setPicked] = useState<File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);

  // A hand-in that went through: start again from what is stored.
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data?.ok) {
      setPicked([]);
      if (fileInput.current) fileInput.current.value = '';
    }
  }, [fetcher.state, fetcher.data]);
  useEffect(() => {
    setText(submission?.body ?? '');
    setKeep(submission?.files.map(f => f.id) ?? []);
  }, [submission?.id, submission?.submittedAt, submission?.body, submission?.files]);

  const fileCount = keep.length + picked.length;
  const tooMany = fileCount > HANDIN_MAX_FILES;
  const tooBig = picked.some(f => f.size > HANDIN_FILE_MAX_BYTES);
  const empty = text.trim() === '' && fileCount === 0;

  const submit = () => {
    const form = new FormData();
    form.set('body', text);
    for (const id of keep) form.append('keep', id);
    for (const file of picked) form.append('files', file);
    fetcher.submit(form, { method: 'post', encType: 'multipart/form-data' });
  };

  const due = assignment.studentDeadline;
  const pastDue = due != null && dayjs().isAfter(dayjs(due).add(own.extensionHours, 'hour'));

  return (
    <div className="flex flex-col gap-4 max-w-3xl">
      <Link
        to={loaderData.backTo}
        className="inline-flex items-center gap-1 text-sm text-ink-3 hover:text-ink-1 w-fit"
      >
        <IconChevronLeft size={16} /> {loaderData.backLabel}
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold text-ink-1">{assignment.title}</h1>
        <span className="text-sm text-ink-3">
          {due ? `Due ${fmt(due)}` : 'No due date'}
          {own.extensionHours > 0 ? ` (+${own.extensionHours}h)` : ''}
        </span>
      </div>

      <div className="rounded-2xl bg-panel ring-1 ring-line p-5 sm:p-6 flex flex-col gap-6">
        {assignment.description ? (
          <section>
            <h2 className="text-sm font-semibold text-ink-1 mb-2">Instructions</h2>
            <div className="whitespace-pre-wrap break-words text-sm text-ink-1">
              {assignment.description}
            </div>
          </section>
        ) : null}
        <CourseworkMaterials materials={materials} />

        {submission && (
          <section className="text-sm text-ink-2">
            Handed in {fmt(submission.submittedAt)}
            {submission.lateHours > 0 && (
              <span className="ml-2 chip chip-submitted">{submission.lateHours}h late</span>
            )}
            {submission.isLateOverride && (
              <span className="ml-2 text-xs text-ink-3">Late penalty waived</span>
            )}
          </section>
        )}

        {submission &&
        assignment.gradesReleased &&
        (submission.gradeEmoji || submission.feedback) ? (
          <section className="rounded-xl bg-paper ring-1 ring-line p-4 flex flex-col gap-2">
            <h2 className="text-sm font-semibold text-ink-1">Your grade</h2>
            {submission.gradeEmoji ? (
              <Emoji emoji={submission.gradeEmoji} fontSize={24} />
            ) : (
              <span className="text-sm text-ink-3">No grade</span>
            )}
            {submission.feedback && (
              <div className="mt-1">
                <div className="whitespace-pre-wrap break-words text-sm text-ink-1">
                  {submission.feedback.text}
                </div>
                <div className="mt-1 text-xs text-ink-3">
                  {submission.feedback.authorName ?? 'Your teaching team'} ·{' '}
                  {fmt(submission.feedback.updatedAt)}
                </div>
              </div>
            )}
          </section>
        ) : null}

        <section className="flex flex-col gap-3">
          <h2 className="text-sm font-semibold text-ink-1">Your work</h2>
          <Input.TextArea
            rows={8}
            value={text}
            maxLength={HANDIN_TEXT_MAX_CHARS}
            disabled={!canSubmit || busy}
            onChange={e => setText(e.target.value)}
            placeholder="Write your answer here, attach files below, or both."
          />
          {(submission?.files.length ?? 0) > 0 && (
            <ul className="flex flex-col gap-1.5">
              {submission!.files.map(f => {
                const kept = keep.includes(f.id);
                return (
                  <li key={f.id} className="flex items-center gap-2 text-sm">
                    <a
                      href={`/api/handin-file/${classSlug}/${f.id}`}
                      className={`inline-flex items-center gap-2 hover:underline ${kept ? 'text-ink-1' : 'text-ink-4 line-through'}`}
                    >
                      <IconFile size={15} className="text-ink-3" />
                      {f.filename}
                      <span className="text-ink-3">{formatBytes(f.sizeBytes)}</span>
                      <IconDownload size={14} className="text-ink-3" />
                    </a>
                    {canSubmit && (
                      <button
                        type="button"
                        className="text-xs text-ink-3 hover:text-ink-1"
                        onClick={() =>
                          setKeep(k => (kept ? k.filter(id => id !== f.id) : [...k, f.id]))
                        }
                        aria-label={kept ? `Remove ${f.filename}` : `Keep ${f.filename}`}
                      >
                        {kept ? <IconX size={14} /> : 'Keep'}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {canSubmit && !filesAvailable && (
            <div className="text-xs text-ink-3">{REFUSALS.storage_not_configured}</div>
          )}
          {canSubmit && filesAvailable && (
            <div className="flex flex-col gap-1">
              <input
                ref={fileInput}
                type="file"
                multiple
                className="text-sm text-ink-2"
                onChange={e => setPicked(Array.from(e.target.files ?? []))}
              />
              <span className="text-xs text-ink-3">
                Up to {HANDIN_MAX_FILES} files in all, {HANDIN_FILE_MAX_BYTES / 1024 / 1024} MB
                each.
              </span>
            </div>
          )}
          {(tooMany || tooBig) && (
            <div className="text-sm text-rose-ink">
              {tooMany ? `At most ${HANDIN_MAX_FILES} files.` : 'A file is over the size limit.'}
            </div>
          )}
          {fetcher.data && (
            <div
              role="status"
              className={`text-sm ${fetcher.data.ok ? 'text-mint-ink' : 'text-rose-ink'}`}
            >
              {fetcher.data.ok ? fetcher.data.message : fetcher.data.error}
            </div>
          )}
          {whyNot ? (
            <div className="text-sm text-ink-3">
              {whyNot}
              {acceptLink && (
                <>
                  {' '}
                  <Link to={acceptLink} className="text-ink-1 underline">
                    Go to your classes
                  </Link>
                </>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-3">
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || empty || tooMany || tooBig}
                onClick={submit}
              >
                {busy ? 'Handing in…' : submission ? 'Hand in again' : 'Hand in'}
              </button>
              {pastDue && (
                <span className="text-sm text-amber-ink">
                  The due date has passed: this hand-in will be marked late.
                </span>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};

export default HandInPage;
