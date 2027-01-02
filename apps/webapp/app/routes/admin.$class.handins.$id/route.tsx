import { useEffect, useMemo, useRef, useState } from 'react';
import { useFetcher, useNavigate, useSearchParams } from 'react-router';
import { Input, Select, Switch, Tooltip } from 'antd';
import dayjs from 'dayjs';
import {
  IconChevronLeft,
  IconChevronRight,
  IconDownload,
  IconEyeOff,
  IconMessage,
  IconX,
} from '@tabler/icons-react';
import { Avatar, Button, Panel, Pill, useCallout } from '@classmoji/ui-components';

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
import { HandInFilePreview } from '~/components/features/handins/HandInFileViewer';
import BreadcrumbTrail from '~/components/ui/links/BreadcrumbTrail';
import TextLink from '~/components/ui/links/TextLink';
import SearchInput from '~/components/ui/inputs/SearchInput';
import SegmentedControl from '~/components/ui/SegmentedControl';
import FileTypeIcon from '~/components/features/handins/FileTypeIcon';
import SubmissionComments from '~/components/features/handins/SubmissionComments';
import AssignmentFormModal from '~/components/features/assignments/AssignmentFormModal';
import type { AssignmentRowData } from '~/components/features/assignments/AssignmentsTable';
import { readLimitedJson } from '~/utils/limitedJson.server';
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

  const [primaryPages, editAssignment, modules, candidates, tags] = await Promise.all([
    // Draft-inclusive, unlike the student instructions screen: the teaching
    // team still needs to reach a not-yet-published instructions page from here.
    ClassmojiService.page.findFirstLinkedByAssignmentIds([listed.assignment.id], {
      classroomId: classroom.id,
    }),
    // The same shape REPO's assignment page edits, for the same "Edit
    // assignment" modal (AssignmentFormModal reads it as AssignmentRowData).
    ClassmojiService.assignment.findByIdInClassroom(listed.assignment.id, classroom.id),
    ClassmojiService.module.findByClassroomSlug(classSlug),
    ClassmojiService.module.getCandidateContent(classroom.id),
    ClassmojiService.organizationTag.findByClassroomId(classroom.id),
  ]);
  if (!editAssignment) throw new Response('Assignment not found', { status: 404 });
  const instructionsPage = primaryPages[listed.assignment.id] ?? null;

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
      weight: listed.assignment.weight,
      isExtraCredit: listed.assignment.is_extra_credit,
      studentDeadline: listed.assignment.student_deadline,
      graderDeadline: listed.assignment.grader_deadline,
      gradesReleased: listed.assignment.grades_released,
      isPublished: listed.assignment.is_published,
      // A team assignment: one row and one submission per team.
      isTeam: listed.assignment.team_tag_id !== null,
    },
    instructionsPage,
    rows: listed.rows,
    viewerId: userId,
    selected,
    // Best first, as a picker shows a scale.
    scale: Object.entries(scale)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([emoji]) => emoji),
    canGrade: writable,
    canRelease: writable && (role === 'OWNER' || role === 'TEACHER'),
    // Same gate REPO's assignment page uses for its own "Edit assignment".
    canEdit: rolePrefix === 'admin' || rolePrefix === 'teacher',
    editAssignment,
    modules: modules.map(m => ({ id: m.id, title: m.title })),
    candidatePages: candidates.pages,
    candidateSlides: candidates.slides,
    tags: tags.map(t => ({ id: t.id, name: t.name })),
  };
};

const OWNER_TEACHER_INTENTS = new Set(['release']);

type ActionResult = { ok: true; message: string } | { ok: false; error: string };

/** A body holds feedback at its cap (6 bytes a character at most, escaped) and a few fields. */
const REQUEST_MAX_BYTES = 64 * 1024;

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

  const data = await readLimitedJson(request, REQUEST_MAX_BYTES);
  // Only feedback text can grow a request past the cap.
  if (data === 'too_large') {
    return fail(`Feedback can be at most ${SUBMISSION_FEEDBACK_MAX_LABEL} characters.`, 413);
  }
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

type Row = Route.ComponentProps['loaderData']['rows'][number];
type Filter = 'all' | 'ungraded' | 'late' | 'missing';

const FILTERS: Array<{ key: Filter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'ungraded', label: 'To grade' },
  { key: 'late', label: 'Late' },
  { key: 'missing', label: 'Not submitted' },
];

/** Submitted, not graded, and someone this viewer grades (never their own). */
const needsGrading = (row: Row) =>
  !!row.submission && !row.submission.gradeEmoji && !row.submission.withheld && !row.isOwn;

const matches = (row: Row, filter: Filter) =>
  filter === 'all'
    ? true
    : filter === 'ungraded'
      ? needsGrading(row)
      : filter === 'late'
        ? (row.submission?.lateHours ?? 0) > 0
        : !row.submission;

/** A student's (or team's) status pill. Missing once their own due date has passed. */
const StatusPill = ({ row }: { row: Row }) => {
  const s = row.submission;
  if (row.noTeam) return <Pill hue="honey">No team</Pill>;
  if (!s) {
    const pastDue = row.dueAt != null && dayjs().isAfter(dayjs(row.dueAt));
    return pastDue ? <Pill hue="rose">Missing</Pill> : <Pill hue="neutral">Not submitted</Pill>;
  }
  if (s.lateHours > 0) return <Pill hue="amber">{s.lateHours}h late</Pill>;
  return <Pill hue="mint">Submitted</Pill>;
};

const Stat = ({ label, value, of }: { label: string; value: number; of?: number }) => (
  <Panel className="px-4 py-3 flex flex-col gap-0.5">
    <span className="text-xs font-medium text-ink-3">{label}</span>
    <span className="text-xl font-bold tabular-nums text-ink-1">
      {value}
      {of != null && <span className="text-sm font-medium text-ink-3"> of {of}</span>}
    </span>
  </Panel>
);

const studentName = (row: { student: { name: string | null } }) =>
  row.student.name ?? 'Unnamed student';

/** A team's members, by name: "Ada, Grace and Linus". */
const memberNames = (team: { members: { name: string | null }[] } | null): string => {
  const names = (team?.members ?? []).map(m => m.name ?? 'Unnamed student');
  if (names.length === 0) return 'No members';
  return names.length === 1
    ? names[0]!
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
};

/**
 * The screen has two states in one route. With no `?s=`: the roster, with
 * filters and search. With `?s=<submission id>`: the grading workspace for
 * that student, the work on the left (notes, files shown in the page) and the
 * assessment on the right (grade, feedback, lateness, comments), with previous
 * and next along the roster. No drawer and no pop-up.
 */
const HandInsPage = ({ loaderData }: Route.ComponentProps) => {
  const {
    classSlug,
    rolePrefix,
    assignment,
    instructionsPage,
    rows,
    selected,
    scale,
    canGrade,
    canRelease,
    canEdit,
    editAssignment,
    modules,
    candidatePages,
    candidateSlides,
    tags,
  } = loaderData;
  const [searchParams, setSearchParams] = useSearchParams();
  const [editing, setEditing] = useState(canEdit && searchParams.get('edit') === '1');
  // Where the instructions-page link sends its own `&from=`, same lookup the
  // breadcrumb's backTo/backLabel used in the loader.
  const navFrom = navFromItem(searchParams.toString());
  const navigate = useNavigate();
  const callout = useCallout();
  const fetcher = useFetcher<ActionResult>();
  const releaseFetcher = useFetcher<ActionResult>();
  const busy = fetcher.state !== 'idle';
  const [feedback, setFeedback] = useState(selected?.feedback ?? '');
  // The student or team whose thread is open from the list, with nothing submitted yet.
  const [asking, setAsking] = useState<string | null>(null);
  const askingRow = rows.find(row => row.student.id === asking && !row.submission) ?? null;
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [fileId, setFileId] = useState<string | null>(null);
  useEffect(() => setFeedback(selected?.feedback ?? ''), [selected?.id, selected?.feedback]);
  // A new student: back to their first file.
  useEffect(() => setFileId(null), [selected?.id]);

  // What a write answered, said once.
  const told = useRef<ActionResult | undefined>(undefined);
  const answer = fetcher.state === 'idle' ? fetcher.data : undefined;
  const releaseAnswer = releaseFetcher.state === 'idle' ? releaseFetcher.data : undefined;
  useEffect(() => {
    const latest = answer ?? releaseAnswer;
    if (!latest || told.current === latest) return;
    told.current = latest;
    callout.show(
      latest.ok
        ? { variant: 'success', title: latest.message, autoDismissMs: 3000 }
        : { variant: 'error', title: latest.error, autoDismissMs: 8000 }
    );
  }, [answer, releaseAnswer, callout]);

  const post = (intent: string, body: Record<string, unknown>, which = fetcher) =>
    which.submit(JSON.stringify(body), {
      method: 'post',
      action: `/${rolePrefix}/${classSlug}/handins/${assignment.id}?/${intent}`,
      encType: 'application/json',
    });

  const feedbackDirty = !!selected && feedback !== (selected.feedback ?? '');
  const open = (id: string | null) => {
    if (feedbackDirty) {
      callout.show({
        variant: 'info',
        title: 'Save your feedback first',
        message: 'Your feedback on this submission has changes that are not saved.',
        autoDismissMs: 5000,
      });
      return;
    }
    const next = new URLSearchParams(searchParams);
    if (id) next.set('s', id);
    else next.delete('s');
    setSearchParams(next, { preventScrollReset: true });
  };

  const submitted = rows.filter(r => r.submission);
  const stats = {
    submitted: submitted.length,
    late: submitted.filter(r => (r.submission?.lateHours ?? 0) > 0).length,
    graded: submitted.filter(r => r.submission?.gradeEmoji).length,
    ungraded: rows.filter(needsGrading).length,
  };
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter(
      row =>
        matches(row, filter) &&
        (!q ||
          studentName(row).toLowerCase().includes(q) ||
          // A team is found by a member's name too.
          (row.team?.members ?? []).some(m => (m.name ?? '').toLowerCase().includes(q)))
    );
  }, [rows, filter, query]);

  // Previous and next run along the submitted students, in roster order.
  const at = selected ? submitted.findIndex(r => r.submission?.id === selected.id) : -1;
  const previous = at > 0 ? submitted[at - 1] : null;
  const next = at >= 0 && at < submitted.length - 1 ? submitted[at + 1] : null;
  const nextUngraded =
    [...submitted.slice(at + 1), ...submitted.slice(0, Math.max(at, 0))].find(needsGrading) ?? null;

  // J and K step along the roster, U jumps to the next one to grade. Not while
  // typing, and not with a modifier (the browser's own shortcuts).
  const keys = useRef({ previous, next, nextUngraded, open });
  keys.current = { previous, next, nextUngraded, open };
  const grading = Boolean(selected);
  useEffect(() => {
    if (!grading) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      const to =
        event.key === 'j'
          ? keys.current.next
          : event.key === 'k'
            ? keys.current.previous
            : event.key === 'u'
              ? keys.current.nextUngraded
              : null;
      if (to?.submission) keys.current.open(to.submission.id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [grading]);

  const listHref = `/${rolePrefix}/${classSlug}/handins/${assignment.id}`;
  const crumbs = [
    { key: 'root', label: loaderData.backLabel, to: loaderData.backTo },
    selected
      ? { key: 'assignment', label: assignment.title, to: listHref }
      : { key: 'assignment', label: assignment.title },
    ...(selected ? [{ key: 'student', label: studentName(selected) }] : []),
  ];

  const releaseControl = canRelease && (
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
  );

  // ── The roster ────────────────────────────────────────────────────────────
  if (!selected) {
    const first = rows.find(needsGrading);
    return (
      <div className="flex flex-col">
        <BreadcrumbTrail
          onBack={() => navigate(loaderData.backTo)}
          backLabel={`Back to ${loaderData.backLabel.toLowerCase()}`}
          items={crumbs}
        />
        <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h1 className="text-2xl font-bold text-ink-1 truncate">{assignment.title}</h1>
            <div className="mt-1 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-ink-3">
              <span className="flex items-center gap-2">
                <Pill hue="teal">File upload</Pill>
                {!assignment.isPublished && <Pill hue="neutral">Draft</Pill>}
              </span>
              <span className="inline-flex items-center gap-1">
                Instructions{' '}
                {instructionsPage ? (
                  <>
                    <TextLink
                      to={`/${rolePrefix}/${classSlug}/pages/${instructionsPage.id}?assignmentId=${assignment.id}${navFrom ? `&from=${navFrom.section}` : ''}`}
                      important
                    >
                      {instructionsPage.title}
                    </TextLink>
                    {instructionsPage.is_draft && (
                      <Tooltip title="Draft — not visible to students yet">
                        <IconEyeOff size={14} className="text-ink-4 shrink-0" />
                      </Tooltip>
                    )}
                  </>
                ) : (
                  <span className="text-ink-1 font-medium">No instructions yet</span>
                )}
              </span>
              <span>
                Due{' '}
                <span className="text-ink-1 font-medium">
                  {fmt(assignment.studentDeadline) ?? 'No deadline'}
                </span>
              </span>
              <span>
                Grading due{' '}
                <span className="text-ink-1 font-medium">
                  {fmt(assignment.graderDeadline) ?? 'No deadline'}
                </span>
              </span>
              <span>
                Weight <span className="text-ink-1 font-medium">{assignment.weight}%</span>
                {assignment.isExtraCredit && (
                  <Pill hue="mint" className="ml-1">
                    EC
                  </Pill>
                )}
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {releaseControl}
            {canEdit && <Button onClick={() => setEditing(true)}>Edit assignment</Button>}
            <Button
              variant={first?.submission ? 'primary' : 'ghost'}
              disabled={!first?.submission}
              onClick={() => first?.submission && open(first.submission.id)}
            >
              {stats.ungraded > 0 ? `Grade ${stats.ungraded} to grade` : 'Nothing to grade'}
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
          <Stat
            label="Submitted"
            value={stats.submitted}
            // Students no team has cannot submit: they are not counted.
            of={rows.filter(row => !row.noTeam).length}
          />
          <Stat label="Late" value={stats.late} />
          <Stat label="Graded" value={stats.graded} of={stats.submitted} />
          <Stat label="To grade" value={stats.ungraded} />
        </div>

        <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
          <SegmentedControl
            items={FILTERS.map(f => ({
              key: f.key,
              label: f.label,
              count: rows.filter(row => matches(row, f.key)).length,
            }))}
            activeKey={filter}
            onChange={setFilter}
            ariaLabel="Filter submissions"
          />
          <SearchInput
            query={query}
            setQuery={setQuery}
            placeholder={assignment.isTeam ? 'Search teams' : 'Search students'}
            className=""
            width="18rem"
          />
        </div>

        <Panel className="p-2 sm:p-3 min-h-[calc(100vh-24rem)]">
          {rows.length === 0 ? (
            <div className="py-12 text-center">
              <div className="font-medium text-ink-3">No students yet</div>
              <div className="text-sm text-ink-3">
                Submissions show here once students join the class.
              </div>
            </div>
          ) : visible.length === 0 ? (
            <div className="py-12 text-center">
              <div className="font-medium text-ink-3">No students match</div>
              <div className="text-sm text-ink-3">Try another filter or search.</div>
            </div>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-ink-3">
                  <th className="px-3 py-2 font-medium">
                    {assignment.isTeam ? 'Team' : 'Student'}
                  </th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium hidden sm:table-cell">Submitted</th>
                  <th className="px-3 py-2 font-medium hidden md:table-cell">Files</th>
                  <th className="px-3 py-2 font-medium">Grade</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {visible.map(row => {
                  const s = row.submission;
                  // Nothing submitted yet, but the thread can be read (a
                  // student may ask before submitting).
                  const ask = !s && !row.noTeam ? () => setAsking(row.student.id) : undefined;
                  return (
                    <tr
                      key={row.student.id}
                      className={`border-t border-line ${s || ask ? 'cursor-pointer hover:bg-panel-hover' : ''}`}
                      onClick={s ? () => open(s.id) : ask}
                    >
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Avatar
                            image={row.student.image}
                            name={row.student.name}
                            seed={row.student.id}
                            size={28}
                          />
                          <span className="min-w-0">
                            <span className="block truncate font-medium text-ink-1">
                              {studentName(row)}
                            </span>
                            {row.team && (
                              <span className="block truncate text-xs text-ink-3">
                                {memberNames(row.team)}
                              </span>
                            )}
                          </span>
                          {row.isOwn && (
                            <span className="text-xs text-ink-3">
                              {row.team ? '(your team)' : '(you)'}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <StatusPill row={row} />
                      </td>
                      <td className="px-3 py-2.5 text-ink-2 hidden sm:table-cell">
                        {s ? fmt(s.submittedAt) : <span className="text-ink-4">–</span>}
                      </td>
                      <td className="px-3 py-2.5 text-ink-2 hidden md:table-cell">
                        {s ? s.fileCount : <span className="text-ink-4">–</span>}
                      </td>
                      <td className="px-3 py-2.5">
                        {s?.gradeEmoji ? (
                          <Emoji emoji={s.gradeEmoji} fontSize={18} />
                        ) : s ? (
                          <span className="text-ink-3">{s.withheld ? 'Hidden' : 'To grade'}</span>
                        ) : (
                          <span className="text-ink-4">–</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {row.comments > 0 && (
                          <span
                            className="mr-3 inline-flex items-center gap-1 text-xs text-ink-3"
                            title={`${row.comments} ${row.comments === 1 ? 'comment' : 'comments'}`}
                          >
                            <IconMessage size={14} />
                            {row.comments}
                          </span>
                        )}
                        {s && (
                          <button
                            type="button"
                            className="inline-flex items-center gap-0.5 text-ink-2 hover:text-ink-1"
                            onClick={event => {
                              event.stopPropagation();
                              open(s.id);
                            }}
                          >
                            {s.gradeEmoji || row.isOwn ? 'Open' : 'Grade'}
                            <IconChevronRight size={15} />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Panel>
        {askingRow && (
          <Panel className="p-5 sm:p-6">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div className="text-sm">
                <span className="font-medium text-ink-1">{studentName(askingRow)}</span>
                <span className="text-ink-3"> · nothing submitted yet</span>
              </div>
              <button
                type="button"
                aria-label="Close comments"
                className="text-ink-3 hover:text-ink-1"
                onClick={() => setAsking(null)}
              >
                <IconX size={16} />
              </button>
            </div>
            <SubmissionComments
              key={askingRow.student.id}
              classSlug={classSlug}
              assignmentId={assignment.id}
              studentId={askingRow.student.id}
              team={askingRow.team !== null}
              canWrite={canGrade}
              viewerId={loaderData.viewerId}
            />
          </Panel>
        )}

        <AssignmentFormModal
          open={editing}
          onClose={() => setEditing(false)}
          classSlug={classSlug}
          modules={modules}
          repositories={[]}
          forms={[]}
          pages={candidatePages}
          slides={candidateSlides}
          boundFormIds={new Set()}
          tags={tags}
          assignment={editAssignment as unknown as AssignmentRowData}
        />
      </div>
    );
  }

  // ── The grading workspace ─────────────────────────────────────────────────
  const file = selected.files.find(f => f.id === fileId) ?? selected.files[0] ?? null;
  const selectedRow = submitted[at] ?? null;

  return (
    <div className="flex flex-col">
      <BreadcrumbTrail
        onBack={() => open(null)}
        backLabel="Back to all submissions"
        items={crumbs}
      />

      <div className="grid gap-3 lg:grid-cols-[17rem_minmax(0,1fr)] items-start">
        {/* The list stays beside the open submission (wide screens). */}
        <Panel className="hidden lg:flex flex-col p-2 sticky top-3 max-h-[calc(100vh-7rem)]">
          <div className="p-1 pb-2">
            <SearchInput
              query={query}
              setQuery={setQuery}
              placeholder={assignment.isTeam ? 'Search teams' : 'Search students'}
              className=""
              width="100%"
            />
          </div>
          <ul className="min-h-0 flex-1 overflow-y-auto">
            {visible.map(row => {
              const s = row.submission;
              const active = s?.id === selected.id;
              return (
                <li key={row.student.id}>
                  <button
                    type="button"
                    disabled={!s}
                    aria-current={active}
                    onClick={() => s && open(s.id)}
                    className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm ${
                      active
                        ? 'bg-nav-hover text-ink-0 font-medium'
                        : s
                          ? 'text-ink-1 hover:bg-nav-hover'
                          : 'text-ink-3 cursor-default'
                    }`}
                  >
                    <Avatar
                      image={row.student.image}
                      name={row.student.name}
                      seed={row.student.id}
                      size={24}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{studentName(row)}</span>
                      <span
                        className={`block truncate text-xs font-normal ${
                          !s &&
                          !row.noTeam &&
                          row.dueAt != null &&
                          dayjs().isAfter(dayjs(row.dueAt))
                            ? 'text-rose-ink'
                            : s && s.lateHours > 0
                              ? 'text-amber-ink'
                              : 'text-ink-3'
                        }`}
                      >
                        {row.noTeam
                          ? 'No team'
                          : !s
                            ? row.dueAt != null && dayjs().isAfter(dayjs(row.dueAt))
                              ? 'Missing'
                              : 'Not submitted'
                            : s.lateHours > 0
                              ? `${s.lateHours}h late · ${fmt(s.submittedAt)}`
                              : fmt(s.submittedAt)}
                      </span>
                    </span>
                    {s?.gradeEmoji ? (
                      <Emoji emoji={s.gradeEmoji} fontSize={15} />
                    ) : needsGrading(row) ? (
                      <span className="size-2 shrink-0 rounded-full bg-accent" title="To grade" />
                    ) : !s ? (
                      <span className="text-xs text-ink-4">–</span>
                    ) : null}
                  </button>
                </li>
              );
            })}
            {visible.length === 0 && (
              <li className="px-2 py-3 text-sm text-ink-3">No students match.</li>
            )}
          </ul>
        </Panel>

        <div className="min-w-0 flex flex-col">
          <Panel className="px-3 py-2.5 mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                className="btn btn-sm"
                disabled={!previous?.submission}
                onClick={() => previous?.submission && open(previous.submission.id)}
                aria-label="Previous student"
                title="Previous student (K)"
              >
                <IconChevronLeft size={16} />
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!next?.submission}
                onClick={() => next?.submission && open(next.submission.id)}
                aria-label="Next student"
                title="Next student (J)"
              >
                <IconChevronRight size={16} />
              </button>
            </div>
            <span className="lg:hidden">
              <Select
                aria-label="Student"
                value={selected.id}
                onChange={open}
                showSearch
                optionFilterProp="label"
                style={{ minWidth: '14rem' }}
                options={submitted.map(row => ({
                  value: row.submission?.id ?? '',
                  label: studentName(row),
                }))}
              />
            </span>
            <span className="hidden lg:inline text-sm font-semibold text-ink-1">
              {studentName(selected)}
            </span>
            {selected.team && (
              <span className="hidden xl:inline max-w-64 truncate text-sm text-ink-3">
                {memberNames(selected.team)}
              </span>
            )}
            <span className="text-sm text-ink-3 tabular-nums">
              {at + 1} of {submitted.length}
            </span>
            <div className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
              {selectedRow && <StatusPill row={selectedRow} />}
              <span>{fmt(selected.submittedAt)}</span>
              {selected.team && (
                <span className="text-ink-3">
                  by {selected.team.submittedBy.name ?? 'a member'}
                </span>
              )}
              {selected.submitCount > 1 && (
                <span className="text-ink-3">submitted {selected.submitCount} times</span>
              )}
            </div>
            <div className="ml-auto flex items-center gap-2">
              {releaseControl}
              <Button
                disabled={!nextUngraded?.submission}
                onClick={() => nextUngraded?.submission && open(nextUngraded.submission.id)}
                title="Next to grade (U)"
              >
                Next to grade
              </Button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => open(null)}
                aria-label="Close submission"
                title="Close and show the full list"
              >
                <IconX size={16} />
              </button>
            </div>
          </Panel>

          <div className="grid gap-3 2xl:grid-cols-[minmax(0,1fr)_22rem] items-start">
            {/* The work */}
            <Panel className="p-4 flex flex-col gap-4 min-w-0">
              {selected.body && (
                <section>
                  <h2 className="text-sm font-semibold text-ink-1 mb-1.5">
                    {selected.team ? 'Notes from the team' : 'Notes from the student'}
                  </h2>
                  <div className="whitespace-pre-wrap break-words text-sm text-ink-1">
                    {selected.body}
                  </div>
                </section>
              )}
              <section className="flex flex-col gap-2 min-w-0">
                <h2 className="text-sm font-semibold text-ink-1">
                  Files{selected.files.length > 0 ? ` (${selected.files.length})` : ''}
                </h2>
                {selected.files.length === 0 ? (
                  <div className="text-sm text-ink-3">No files in this submission.</div>
                ) : (
                  <>
                    <div
                      className="flex flex-wrap gap-2"
                      role="tablist"
                      aria-label="Submitted files"
                    >
                      {selected.files.map(f => {
                        const active = f.id === file?.id;
                        return (
                          <button
                            key={f.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            onClick={() => setFileId(f.id)}
                            className={`inline-flex max-w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm ring-1 ${
                              active
                                ? 'ring-accent text-ink-0 font-medium'
                                : 'ring-line text-ink-2 hover:text-ink-1 hover:ring-line-strong'
                            }`}
                          >
                            <FileTypeIcon name={f.filename} size={16} />
                            <span className="truncate">{f.filename}</span>
                            <span className="text-xs text-ink-3 shrink-0">
                              {formatBytes(f.sizeBytes)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    {file && (
                      <div className="rounded-lg ring-1 ring-line overflow-hidden">
                        <div className="flex items-center gap-3 border-b border-line px-3 py-2 text-sm">
                          <span className="min-w-0 flex-1 truncate font-medium text-ink-1">
                            {file.filename}
                          </span>
                          <a
                            href={`/api/handin-file/${classSlug}/${file.id}`}
                            className="inline-flex shrink-0 items-center gap-1 text-ink-2 hover:text-ink-1"
                          >
                            <IconDownload size={15} /> Download
                          </a>
                        </div>
                        <div className="h-[70vh] overflow-auto">
                          <HandInFilePreview classSlug={classSlug} file={file} />
                        </div>
                      </div>
                    )}
                  </>
                )}
              </section>
            </Panel>

            {/* The assessment */}
            <div className="flex flex-col gap-3 min-w-0">
              {selected.isOwn ? (
                <Panel className="p-4 text-sm text-ink-3">
                  This is your own submission: someone else grades it.
                </Panel>
              ) : (
                <>
                  <Panel className="p-4">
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
                                  : 'ring-line hover:bg-panel-hover'
                              }`}
                            >
                              <Emoji emoji={emoji} />
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <div className="mt-2 text-xs text-ink-3">
                      {selected.gradedBy
                        ? `By ${selected.gradedBy.name ?? 'a grader'} · ${fmt(selected.gradedAt)}`
                        : 'Not graded yet'}
                      {!assignment.gradesReleased && ' · students see it once grades are released'}
                    </div>
                  </Panel>

                  <Panel className="p-4">
                    <h2 className="text-sm font-semibold text-ink-1 mb-2">Feedback</h2>
                    <Input.TextArea
                      rows={5}
                      value={feedback}
                      maxLength={SUBMISSION_FEEDBACK_MAX_CHARS}
                      disabled={!canGrade}
                      onChange={e => setFeedback(e.target.value)}
                      placeholder="Students read this once grades are released."
                    />
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span className="text-xs text-ink-3">
                        {selected.feedbackBy
                          ? `Last edited by ${selected.feedbackBy.name ?? 'a grader'} · ${fmt(selected.feedbackAt)}`
                          : ''}
                      </span>
                      <button
                        type="button"
                        className="btn btn-primary shrink-0"
                        disabled={!canGrade || busy || !feedbackDirty}
                        onClick={() => post('feedback', { submissionId: selected.id, feedback })}
                      >
                        Save feedback
                      </button>
                    </div>
                    {!assignment.gradesReleased && (selected.feedback || selected.gradeEmoji) && (
                      <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-3 text-xs text-ink-2">
                        <span>
                          Hidden from students until grades are released
                          {canRelease ? '.' : ' by an owner or teacher.'}
                        </span>
                        {canRelease && (
                          <button
                            type="button"
                            className="btn shrink-0"
                            disabled={busy || feedbackDirty}
                            onClick={() =>
                              post(
                                'release',
                                { grades_released: true, email_students: true },
                                releaseFetcher
                              )
                            }
                          >
                            Release to students
                          </button>
                        )}
                      </div>
                    )}
                  </Panel>

                  {assignment.studentDeadline && (
                    <Panel className="p-4 flex flex-col gap-2 text-sm text-ink-2">
                      <h2 className="text-sm font-semibold text-ink-1">Lateness</h2>
                      <span>
                        {selected.lateHours > 0
                          ? `Submitted ${selected.lateHours}h after the due date.`
                          : selected.isLateOverride
                            ? 'The late penalty is waived.'
                            : 'Submitted on time.'}
                      </span>
                      <label className="flex items-center gap-2">
                        <Switch
                          size="small"
                          checked={selected.isLateOverride}
                          disabled={!canGrade || busy}
                          onChange={value =>
                            post('lateOverride', { submissionId: selected.id, value })
                          }
                        />
                        Waive the late penalty
                      </label>
                    </Panel>
                  )}
                </>
              )}
              <SubmissionComments
                classSlug={classSlug}
                assignmentId={assignment.id}
                studentId={selected.student.id}
                team={selected.team !== null}
                canWrite={canGrade}
                viewerId={loaderData.viewerId}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default HandInsPage;
