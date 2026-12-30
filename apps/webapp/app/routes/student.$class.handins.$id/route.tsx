import { useEffect, useRef, useState } from 'react';
import { Link, redirect, useFetcher, useNavigate } from 'react-router';
import { Input } from 'antd';
import dayjs from 'dayjs';
import {
  IconAlertTriangle,
  IconChevronDown,
  IconCircleCheck,
  IconFileText,
  IconPresentation,
  IconUsers,
  IconDownload,
  IconEye,
  IconUpload,
  IconX,
} from '@tabler/icons-react';

import { ClassmojiService } from '@classmoji/services';
import { Pill, useCallout } from '@classmoji/ui-components';
import { spendMenuKey } from '@classmoji/ui-components/menu-key';
import {
  HANDIN_FILE_MAX_BYTES,
  HANDIN_MAX_FILES,
  HANDIN_REQUEST_MAX_BYTES,
  HANDIN_SUBMISSION_MAX_BYTES,
  HANDIN_TEXT_MAX_CHARS,
  studentsWithoutGit,
} from '@classmoji/utils';
import { UploadTooLargeError, readLimitedFormData } from '@classmoji/utils/upload-limit';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';
import { assertClassroomMutationAllowed, requireStudentAccess } from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import { recordView } from '~/utils/viewAudit.server';
import { canMutate } from '~/utils/mutationRefusal.server';
import { navFromItem } from '~/utils/navFrom';
import { signedOutAnswer, unlessSignedOut } from '~/utils/sessionEnded';
import {
  HANDIN_REFUSALS as REFUSALS,
  HANDIN_FORM_SESSION_ENDED,
  PENDING_ACCEPT_MESSAGE as PENDING_ACCEPT,
  handInRefusalMessage,
  handInRefusalStatus,
} from '~/utils/handInRefusals';
import { courseworkMaterials } from '~/utils/courseworkMaterials.server';
import { loadPagesNav } from '~/utils/pagesNav.server';
import MenuDropdown from '~/components/ui/buttons/MenuDropdown';
import {
  PageViewPanel,
  sitePageUrl,
  usePagePeek,
  type PageNavMessage,
} from '~/components/features/pages';
import BreadcrumbTrail from '~/components/ui/links/BreadcrumbTrail';
import { CourseworkStatusPill } from '~/components/features/assignments/CourseworkTags';
import TextLink from '~/components/ui/links/TextLink';
import Emoji from '~/components/ui/display/Emoji';
import { formatBytes } from '~/components/features/media/mediaUploadOptions';
import HandInFileViewer, {
  type ViewableFile,
} from '~/components/features/handins/HandInFileViewer';
import FileTypeIcon from '~/components/features/handins/FileTypeIcon';
import SubmissionComments from '~/components/features/handins/SubmissionComments';
import { previewKind } from '~/components/features/handins/filePreview';
import type { Route } from './+types/route';

/**
 * A student's page for a file upload assignment (SUBMISSION): the
 * instructions, their own submission (files and notes), and, once the
 * assignment's grades are released, their grade and feedback. They submit, or
 * submit again, until it is graded; after the due date (plus the hours bought)
 * it is taken and marked late.
 *
 * Files go from the browser straight to the media bucket: each is started at
 * `api.handin-upload.$class.$assignmentId`, put to the URL it answers, and
 * named in the submission by its upload id.
 *
 * Who: the student gate (STUDENT; a staff member also enrolled reaches it
 * through their STUDENT membership). Only an assignment of this classroom
 * open to students: anything else (another classroom's id, a draft, one not
 * open yet) goes back to the Assignments list, as a hidden row answers
 * everywhere, so no instructions leak before release. Handing in needs an
 * accepted invite and a classroom that takes the student's changes, and is
 * refused while viewing as the student. Their own data: no VIEW row; each
 * hand-in is recorded by the hand-in service.
 *
 * Beside the submission (below it on a narrow screen) sits the student's
 * comment thread with the teaching team (`SubmissionComments`), which reads
 * and writes through `api.handin-comments.$class.$assignmentId`.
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
  // An admin reading as this student (View as): one VIEW row. A person's own
  // page writes none; a failed write does not fail the page.
  if (impersonatedBy && request.method !== 'HEAD') {
    await recordView(request, gate, {
      resourceType: 'ASSIGNMENT_SUBMISSION',
      resourceId: own.submission?.id ?? null,
      tool: 'web:handins.own',
      data: {
        assignment_id: own.assignment.id,
        ...(own.team ? { team_id: own.team.id } : {}),
        files: own.submission?.files.length ?? 0,
      },
    });
  }
  const [accepted, materials, primaryPages] = await Promise.all([
    ClassmojiService.assignmentSubmission.isAcceptedStudent(classroom.id, userId),
    ClassmojiService.studentCoursework.linkedMaterials(classroom.id, [own.assignment.id]),
    ClassmojiService.page.findFirstLinkedByAssignmentIds([own.assignment.id], {
      classroomId: classroom.id,
    }),
  ]);
  // The one page this hand-in resolves to, same rule as the REPO instructions
  // screen (student.$class.assignments_.$id): the pinned instructions page,
  // else the first linked page by (order, created_at). A draft is never
  // shown (treated as if there were no instructions page yet), never swapped
  // for a different, lower-priority linked page.
  const rawPrimaryPage = primaryPages[own.assignment.id] ?? null;
  const primaryPage = rawPrimaryPage && !rawPrimaryPage.is_draft ? rawPrimaryPage : null;
  const pagesNav = primaryPage ? await loadPagesNav(classroom.id) : null;
  const navFrom = navFromItem(url.search);
  const frozen = own.submission?.frozen === true;
  // A pending student accepts on their Classmoji classes page where students
  // need no git account, on the git host's invitation otherwise.
  const pendingNoGit = !accepted && studentsWithoutGit(classroom);
  // Every other linked page/deck, same as the "Linked pages"/"Linked Slides"
  // split on the REPO instructions screen: the instructions page itself isn't
  // repeated here, it's already the content above.
  const linked = courseworkMaterials(materials.get(own.assignment.id), classSlug);
  const otherPages = linked.filter(m => m.kind === 'PAGE' && m.id !== primaryPage?.id);
  const slideDecks = linked.filter(m => m.kind === 'SLIDE');
  return {
    classSlug,
    backLabel: navFrom?.label ?? 'Assignments',
    backTo: navFrom ? `/student/${classSlug}${navFrom.link}` : `/student/${classSlug}/assignments`,
    own,
    otherPages,
    slideDecks,
    primaryPage,
    pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
    siteOrigin: pagesNav?.siteOrigin ?? null,
    siteSlug: primaryPage ? (pagesNav?.siteSlugByPageId[primaryPage.id] ?? null) : null,
    canSubmit:
      accepted &&
      canMutate(classroom, membership?.role) &&
      !impersonatedBy &&
      !frozen &&
      !own.noTeam,
    // The comment thread stays open once the submission is frozen.
    viewerId: userId,
    canComment:
      accepted && canMutate(classroom, membership?.role) && !impersonatedBy && !own.noTeam,
    whyNot: impersonatedBy
      ? 'Submitting is not available while viewing as this student.'
      : !accepted
        ? pendingNoGit
          ? PENDING_ACCEPT
          : REFUSALS.not_student
        : own.noTeam
          ? REFUSALS.no_team
          : frozen
            ? REFUSALS.graded
            : !canMutate(classroom, membership?.role)
              ? 'This classroom is read-only right now.'
              : null,
    // Where a pending student who needs no git account accepts their invite.
    acceptLink: pendingNoGit ? '/select-organization' : null,
    // No media bucket on this deployment: notes only.
    filesAvailable: ClassmojiService.assignmentSubmission.handInFilesAvailable(),
  };
};

type ActionResult =
  | { ok: true; message: string }
  // `retryUploads`: the uploads named are gone, so the files are sent again.
  | { ok: false; error: string; retryUploads?: boolean };

/** The students with a submission being saved by this process. */
const handingIn = new Set<string>();

/**
 * Submit (or again): the notes, the ids of the files to keep, and the ids of
 * the uploads to add (their bytes are in the bucket already). The student is
 * the session user, never an id from the body; the service scopes the rest.
 */
export const action = async ({ params, request }: Route.ActionArgs) => {
  const classSlug = params.class!;
  const gate = await unlessSignedOut(
    requireStudentAccess(request, classSlug, {
      resourceType: 'STUDENT_ASSIGNMENTS',
      action: 'hand_in',
    })
  );
  // Answered as data, so the page keeps the notes and the chosen files.
  if (!gate) return signedOutAnswer(HANDIN_FORM_SESSION_ENDED);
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
        error: 'Submitting is not available while viewing as this student.',
      },
      { status: 403 }
    );
  }

  // One submission at a time per student on this server: each copies its
  // files in the bucket, and the first one creates the submission's row.
  if (handingIn.has(userId)) {
    return Response.json(
      { ok: false, error: 'Your last submission is still being saved. Try again in a moment.' },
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
        return Response.json({ ok: false, error: REFUSALS.too_long }, { status: 413 });
      }
      throw error;
    }
    const body = form.get('body');
    const strings = (name: string) =>
      form.getAll(name).filter((v): v is string => typeof v === 'string');

    const result = await ClassmojiService.assignmentSubmission.submitOwn({
      classroomId: classroom.id,
      assignmentId: params.id!,
      studentId: userId,
      body: typeof body === 'string' ? body : '',
      keepFileIds: strings('keep'),
      uploadIds: strings('upload'),
      actor: await auditActor(request, gate, 'web:handins.submit'),
    });
    if (!result.ok) {
      return Response.json(
        {
          ok: false,
          error: handInRefusalMessage(result.reason, {
            withoutGit: studentsWithoutGit(classroom),
          }),
          retryUploads: result.reason === 'upload_missing',
        } satisfies ActionResult,
        { status: handInRefusalStatus(result.reason) }
      );
    }
    return {
      ok: true,
      message: result.lateHours > 0 ? `Submitted, ${result.lateHours}h late` : 'Submitted',
    } satisfies ActionResult;
  } finally {
    handingIn.delete(userId);
  }
};

const MB = 1024 * 1024;

/**
 * Put one file in the bucket: reserve it, then PUT it to the URL answered.
 * Resolves with the upload's id, or throws an Error whose message is for the
 * student.
 */
const uploadFile = async (classSlug: string, assignmentId: string, file: File): Promise<string> => {
  const started = await fetch(
    `/api/handin-upload/${encodeURIComponent(classSlug)}/${encodeURIComponent(assignmentId)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        contentType: file.type,
        sizeBytes: file.size,
      }),
    }
  );
  if (started.status === 401) throw new Error(HANDIN_FORM_SESSION_ENDED);
  const answer = (await started.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    uploadId?: string;
    uploadUrl?: string;
  } | null;
  if (!started.ok || !answer?.ok || !answer.uploadId || !answer.uploadUrl) {
    throw new Error(answer?.error ?? `Could not upload ${file.name}.`);
  }
  const put = await fetch(answer.uploadUrl, { method: 'PUT', body: file }).catch(() => null);
  if (!put?.ok)
    throw new Error(`Could not upload ${file.name}. Check your connection and try again.`);
  return answer.uploadId;
};

const fmt = (value: string | Date | null | undefined) =>
  value ? dayjs(value).format('ddd MMM D, h:mm A') : null;

const HandInPage = ({ loaderData }: Route.ComponentProps) => {
  const {
    classSlug,
    own,
    otherPages,
    slideDecks,
    canSubmit,
    whyNot,
    acceptLink,
    filesAvailable,
    primaryPage,
    pagesUrl,
    siteOrigin,
    siteSlug,
  } = loaderData;
  const { assignment, submission } = own;
  const navigate = useNavigate();
  const peek = usePagePeek();
  const [current, setCurrent] = useState(
    primaryPage ? { pageId: primaryPage.id, title: primaryPage.title } : null
  );
  const onNav = (message: PageNavMessage) =>
    setCurrent(previous => ({
      pageId: message.pageId,
      title: message.title || previous?.title || primaryPage!.title,
    }));
  const siteUrl = current ? sitePageUrl(siteOrigin, siteSlug ?? undefined) : null;
  const openTarget = siteUrl ? { url: siteUrl, isSite: true } : null;
  const fetcher = useFetcher<ActionResult>();
  // Uploading the files comes first, then the submission itself.
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // Files already in the bucket, so a submission tried again uploads none twice.
  const uploaded = useRef(new Map<File, string>());
  const busy = fetcher.state !== 'idle' || uploading !== null;
  const [text, setText] = useState(submission?.body ?? '');
  const [keep, setKeep] = useState<string[]>(submission?.files.map(f => f.id) ?? []);
  const [picked, setPicked] = useState<File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState<ViewableFile | null>(null);
  const addFiles = (files: FileList | null) => {
    // Copied now: the list is the input's own, and it empties when the input
    // is cleared, which happens before React runs a queued update.
    const chosen = Array.from(files ?? []);
    if (chosen.length > 0) setPicked(p => [...p, ...chosen]);
  };

  const callout = useCallout();
  const status = useRef<HTMLElement>(null);
  const submitSection = useRef<HTMLElement>(null);
  // The answer already told to the student, so a re-render tells it once.
  const told = useRef<ActionResult | undefined>(undefined);

  // The uploads named are gone (swept, or used by a submit whose answer was
  // lost): forget their ids, so the next try uploads the files again.
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data && !fetcher.data.ok && fetcher.data.retryUploads) {
      uploaded.current.clear();
    }
  }, [fetcher.state, fetcher.data]);

  // A submission that went through: say so, show its receipt, and start again
  // from what is stored.
  useEffect(() => {
    if (fetcher.state !== 'idle' || !fetcher.data?.ok || told.current === fetcher.data) return;
    told.current = fetcher.data;
    setPicked([]);
    uploaded.current.clear();
    callout.show({
      variant: 'success',
      title: 'Submission received',
      message: fetcher.data.message,
      autoDismissMs: 5000,
    });
    status.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [fetcher.state, fetcher.data, callout]);
  useEffect(() => {
    setText(submission?.body ?? '');
    setKeep(submission?.files.map(f => f.id) ?? []);
  }, [submission?.id, submission?.submittedAt, submission?.body, submission?.files]);

  const fileCount = keep.length + picked.length;
  const tooMany = fileCount > HANDIN_MAX_FILES;
  const tooBig = picked.some(f => f.size === 0 || f.size > HANDIN_FILE_MAX_BYTES);
  const keptBytes = (submission?.files ?? [])
    .filter(f => keep.includes(f.id))
    .reduce((sum, f) => sum + f.sizeBytes, 0);
  const tooMuch =
    picked.length > 0 &&
    keptBytes + picked.reduce((sum, f) => sum + f.size, 0) > HANDIN_SUBMISSION_MAX_BYTES;
  const empty = text.trim() === '' && fileCount === 0;

  const submit = async () => {
    setUploadError(null);
    const uploadIds: string[] = [];
    try {
      for (const [index, file] of picked.entries()) {
        let id = uploaded.current.get(file);
        if (!id) {
          setUploading({ done: index, total: picked.length });
          id = await uploadFile(classSlug, assignment.id, file);
          uploaded.current.set(file, id);
        }
        uploadIds.push(id);
      }
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : 'Could not upload your files.');
      return;
    } finally {
      setUploading(null);
    }
    const form = new FormData();
    form.set('body', text);
    for (const id of keep) form.append('keep', id);
    for (const id of uploadIds) form.append('upload', id);
    fetcher.submit(form, { method: 'post' });
  };

  const due = assignment.studentDeadline;
  const pastDue = due != null && dayjs().isAfter(dayjs(due).add(own.extensionHours, 'hour'));
  const isLate = (submission?.lateHours ?? 0) > 0 && !submission?.isLateOverride;
  const hasReleasedGrade = assignment.gradesReleased && Boolean(submission?.gradeEmoji);
  // Not submitted and still open: nothing to grade yet, so the Grade entry
  // itself is left out rather than shown with a dash — same rule as the
  // REPO instructions screen's row.
  const showGrade = hasReleasedGrade || Boolean(submission) || pastDue;

  return (
    <div className="flex flex-col gap-4 max-w-6xl">
      <BreadcrumbTrail
        onBack={() => navigate(loaderData.backTo)}
        backLabel={`Back to ${loaderData.backLabel}`}
        items={[
          { key: 'root', label: loaderData.backLabel, to: loaderData.backTo },
          { key: 'current', label: assignment.title },
        ]}
      />

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 mb-4 text-sm">
        <span className="text-ink-3">
          Due{' '}
          <span className="text-ink-1 font-medium">{due ? fmt(due) : 'No due date'}</span>
          {own.extensionHours > 0 ? ` (+${own.extensionHours}h)` : ''}
        </span>
        {!own.noTeam && (
          <span className="flex items-center gap-1.5">
            <CourseworkStatusPill status={submission ? 'SUBMITTED' : 'NOT_SUBMITTED'} />
            {isLate && <Pill hue="amber">{submission!.lateHours}h late</Pill>}
          </span>
        )}
        {assignment.isExtraCredit && <span className="text-ink-3">Extra credit</span>}
        {!own.noTeam && showGrade && (
          <span className="flex items-baseline gap-1.5 text-ink-3">
            Grade
            <span className="inline-flex items-center gap-1">
              {hasReleasedGrade ? (
                <Emoji emoji={submission!.gradeEmoji!} fontSize={16} />
              ) : (
                <span className="text-ink-1 font-medium">Pending</span>
              )}
            </span>
          </span>
        )}
        {otherPages.length > 0 && (
          <MenuDropdown
            trigger={['click']}
            placement="bottomLeft"
            menu={{
              items: otherPages.map(p => ({ key: p.id, label: p.title })),
              // The page opens in the peek drawer, which takes focus.
              onClick: spendMenuKey(({ key }) => {
                const p = otherPages.find(m => m.id === key);
                if (p) peek?.openPeek({ pageId: p.id, title: p.title, from: 'assignments' });
              }),
            }}
          >
            <button
              type="button"
              className="inline-flex items-center gap-1 text-ink-3 hover:text-ink-1"
            >
              <IconFileText size={14} className="shrink-0" />
              Linked pages
              <IconChevronDown size={13} className="shrink-0" />
            </button>
          </MenuDropdown>
        )}
        {slideDecks.length > 0 && (
          <MenuDropdown
            trigger={['click']}
            placement="bottomLeft"
            menu={{
              items: slideDecks.map(d => ({ key: d.id, label: d.title })),
              onClick: ({ key }) => {
                const d = slideDecks.find(m => m.id === key);
                if (d) window.open(d.href, '_blank', 'noreferrer');
              },
            }}
          >
            <button
              type="button"
              className="inline-flex items-center gap-1 text-ink-3 hover:text-ink-1"
            >
              <IconPresentation size={14} className="shrink-0" />
              Linked Slides
              <IconChevronDown size={13} className="shrink-0" />
            </button>
          </MenuDropdown>
        )}
        {!own.noTeam && primaryPage && (
          <TextLink
            className="ml-auto"
            onClick={() => submitSection.current?.scrollIntoView({ behavior: 'smooth' })}
          >
            Jump to Submit
          </TextLink>
        )}
      </div>

      {/* The comment thread always sits below the submission card, full
          width, rather than cramped into a narrow side rail: a page of
          instructions needs that width to read, and the no-page layout
          matches it rather than diverging. */}
      <div className="flex flex-col gap-4">
        <div className="min-w-0 rounded-2xl bg-panel ring-1 ring-line p-5 sm:p-6 flex flex-col gap-6">
          {primaryPage && (
            <section className="min-h-[320px] overflow-hidden rounded-2xl bg-page-over">
              <PageViewPanel
                variant="docked"
                pagesUrl={pagesUrl}
                classSlug={classSlug}
                pageRef={primaryPage.id}
                title={current?.title ?? primaryPage.title}
                openTarget={openTarget}
                onNav={onNav}
                homeRef={primaryPage.id}
                homeTitle={primaryPage.title}
                autoHeight
                roleCeiling="STUDENT"
                comments={false}
              />
            </section>
          )}
          {/* Everything below reads as the submission itself, not the page of
              instructions above it: kept to the same reading width the pages
              reader uses by default, rather than the full card — whether or
              not there is a page, so the two layouts never diverge. */}
          <div className="w-full max-w-4xl mx-auto flex flex-col gap-6">
            {own.team && (
              <section className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
                <IconUsers size={18} className="text-ink-3 shrink-0" />
                <span className="font-medium text-ink-1">{own.team.name}</span>
                <span className="text-ink-3">
                  {own.team.members
                    .map(m =>
                      m.id === loaderData.viewerId ? 'you' : (m.name ?? 'Unnamed student')
                    )
                    .join(', ')}
                </span>
                <span className="basis-full text-xs text-ink-3">
                  Your team submits together: anyone on it can submit or replace the files, and
                  everyone gets the same grade.
                </span>
              </section>
            )}

            {own.noTeam ? null : submission ? (
              <section
                ref={status}
                role="status"
                className="flex flex-wrap items-center gap-2 text-sm text-ink-2"
              >
                <IconCircleCheck size={18} className="text-mint-ink shrink-0" />
                <Pill hue="mint">Submitted</Pill>
                <span>{fmt(submission.submittedAt)}</span>
                {submission.submittedBy && (
                  <span className="text-ink-3">
                    by{' '}
                    {submission.submittedBy.id === loaderData.viewerId
                      ? 'you'
                      : (submission.submittedBy.name ?? 'a teammate')}
                  </span>
                )}
                {submission.lateHours > 0 && <Pill hue="amber">{submission.lateHours}h late</Pill>}
                {submission.isLateOverride && (
                  <span className="text-xs text-ink-3">Late penalty waived</span>
                )}
              </section>
            ) : (
              <section className="flex items-center gap-2 text-sm">
                <Pill hue="honey">Not submitted yet</Pill>
              </section>
            )}

            {assignment.description && (
              <section className="flex flex-col gap-3">
                <h2 className="text-base font-semibold text-ink-1">Submission notes</h2>
                <div className="whitespace-pre-wrap break-words text-sm text-ink-1">
                  {assignment.description}
                </div>
              </section>
            )}

            {submission &&
          assignment.gradesReleased &&
          (submission.gradeEmoji || submission.feedback) ? (
            <section className="rounded-xl ring-1 ring-line p-4 flex flex-col gap-2">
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

          {own.noTeam ? (
            <section className="text-sm text-ink-1">
              <div className="font-medium">{"You're not on a team for this assignment yet"}</div>
              <div className="text-ink-3">
                Teams submit this one together. Ask your instructor to add you to a team.
              </div>
            </section>
          ) : (
            <section ref={submitSection} className="flex flex-col gap-3">
              <h2 className="text-base font-semibold text-ink-1">
                {own.team ? "Your team's files" : 'Your files'}
              </h2>
              {(submission?.files.length ?? 0) > 0 && (
                <ul className="flex flex-col gap-2">
                  {submission!.files.map(f => {
                    const kept = keep.includes(f.id);
                    return (
                      <li
                        key={f.id}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg ring-1 ring-line px-3 py-2 text-sm"
                      >
                        <FileTypeIcon name={f.filename} />
                        <a
                          href={`/api/handin-file/${classSlug}/${f.id}`}
                          className={`min-w-0 flex-1 max-sm:basis-4/5 truncate hover:underline ${kept ? 'text-ink-1 font-medium' : 'text-ink-4 line-through'}`}
                        >
                          {f.filename}
                        </a>
                        <span className="text-xs text-ink-3 shrink-0">
                          {formatBytes(f.sizeBytes)}
                        </span>
                        <span className="text-xs text-ink-3 shrink-0">
                          {kept ? 'Submitted' : 'Will be removed'}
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
                          className="text-ink-3 hover:text-ink-1 shrink-0"
                          aria-label={`Download ${f.filename}`}
                        >
                          <IconDownload size={16} />
                        </a>
                        {canSubmit && (
                          <button
                            type="button"
                            className="text-xs text-ink-3 hover:text-ink-1 shrink-0"
                            disabled={busy}
                            onClick={() =>
                              setKeep(k => (kept ? k.filter(id => id !== f.id) : [...k, f.id]))
                            }
                            aria-label={kept ? `Remove ${f.filename}` : `Keep ${f.filename}`}
                          >
                            {kept ? <IconX size={16} /> : 'Keep'}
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
                <div className="flex flex-col gap-2">
                  {picked.length > 0 && (
                    <ul className="flex flex-col gap-2">
                      {picked.map((f, index) => {
                        const problem =
                          f.size === 0
                            ? 'Empty file'
                            : f.size > HANDIN_FILE_MAX_BYTES
                              ? `Too large: the limit is ${HANDIN_FILE_MAX_BYTES / MB} MB`
                              : null;
                        return (
                          <li
                            key={`${f.name}-${index}`}
                            className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg ring-1 px-3 py-2 text-sm ${
                              problem ? 'ring-rose-bord' : 'ring-line'
                            }`}
                          >
                            <FileTypeIcon name={f.name} />
                            <span className="min-w-0 flex-1 max-sm:basis-4/5 truncate font-medium text-ink-1">
                              {f.name}
                            </span>
                            <span className="text-xs text-ink-3 shrink-0">
                              {formatBytes(f.size)}
                            </span>
                            {problem ? (
                              <span className="text-xs font-medium text-rose-ink shrink-0">
                                {problem}
                              </span>
                            ) : (
                              <span className="text-xs text-amber-ink shrink-0">
                                Not submitted yet
                              </span>
                            )}
                            <button
                              type="button"
                              className="text-ink-3 hover:text-ink-1 shrink-0"
                              disabled={busy}
                              onClick={() => setPicked(p => p.filter((_, i) => i !== index))}
                              aria-label={`Remove ${f.name}`}
                            >
                              <IconX size={16} />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {(tooMany || tooBig || tooMuch) && (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-lg ring-1 ring-rose-bord px-3 py-2 text-sm text-rose-ink"
                    >
                      <IconAlertTriangle size={18} className="shrink-0 mt-0.5" />
                      <span>
                        {tooBig
                          ? `${REFUSALS.file_too_large} Remove it to submit.`
                          : tooMany
                            ? REFUSALS.too_many_files
                            : REFUSALS.submission_too_large}
                      </span>
                    </div>
                  )}
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={e => {
                      // Added to those already chosen; the input is cleared so the
                      // same file can be chosen again after it is removed.
                      addFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <div
                    className={`flex flex-col items-center gap-2 rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors ${
                      dragging ? 'border-accent' : 'border-line-strong'
                    }`}
                    onDragOver={e => {
                      e.preventDefault();
                      if (!busy) setDragging(true);
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={e => {
                      e.preventDefault();
                      setDragging(false);
                      if (!busy) addFiles(e.dataTransfer.files);
                    }}
                  >
                    <IconUpload size={28} className={dragging ? 'text-accent' : 'text-ink-3'} />
                    <span className="text-sm font-medium text-ink-1">
                      Drag files here, or choose them
                    </span>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => fileInput.current?.click()}
                    >
                      {picked.length > 0 || keep.length > 0 ? 'Add files' : 'Choose files'}
                    </button>
                    <span className="max-w-md text-xs text-ink-3">
                      You can add up to {HANDIN_MAX_FILES} files. Each file can be up to{' '}
                      {HANDIN_FILE_MAX_BYTES / MB} MB.
                    </span>
                    <span className="max-w-md text-xs text-ink-3">
                      Submitting a whole project? Zip the folder and upload the zip.
                    </span>
                  </div>
                </div>
              )}
              <div>
                <label htmlFor="handin-notes" className="text-sm font-semibold text-ink-1">
                  Notes <span className="font-normal text-ink-3">(optional)</span>
                </label>
                <p className="text-xs text-ink-3">
                  Part of this submission — for a question, use Comments below instead.
                </p>
              </div>
              <Input.TextArea
                id="handin-notes"
                rows={4}
                value={text}
                maxLength={HANDIN_TEXT_MAX_CHARS}
                disabled={!canSubmit || busy}
                onChange={e => setText(e.target.value)}
                placeholder="Anything your instructor should know about this submission."
              />
              {uploadError && (
                <div role="alert" className="text-sm text-rose-ink">
                  {uploadError}
                </div>
              )}
              {!uploadError && !busy && fetcher.data && !fetcher.data.ok && (
                <div role="alert" className="text-sm text-rose-ink">
                  {fetcher.data.error}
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
                    disabled={busy || empty || tooMany || tooBig || tooMuch}
                    onClick={() => void submit()}
                  >
                    {uploading
                      ? `Uploading ${uploading.done + 1} of ${uploading.total}…`
                      : busy
                        ? 'Submitting…'
                        : submission
                          ? 'Submit again'
                          : 'Submit'}
                  </button>
                  {pastDue && (
                    <span className="text-sm text-amber-ink">
                      The due date has passed: this submission will be marked late.
                    </span>
                  )}
                </div>
              )}
            </section>
          )}
          </div>
        </div>
        {!own.noTeam && (
          <SubmissionComments
            classSlug={classSlug}
            assignmentId={assignment.id}
            team={own.team !== null}
            canWrite={loaderData.canComment}
            viewerId={loaderData.viewerId}
          />
        )}
      </div>
      <HandInFileViewer classSlug={classSlug} file={viewing} onClose={() => setViewing(null)} />
    </div>
  );
};

export default HandInPage;
