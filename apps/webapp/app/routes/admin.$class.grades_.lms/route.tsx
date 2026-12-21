/**
 * Gradebook → LMS: the class's LMS course links, the LMS roster with each
 * learner's match to a student, and each grade target's sync state (the last
 * score sent and when, and any score the LMS refused, "Unpublished in Canvas"
 * when Canvas said so and "Removed in Canvas" for a launched item the LMS
 * removed, the platform's name for another LMS) with the columns removed in
 * Canvas. Staff confirm a
 * proposed match, pick a student, undo a match, ask for a course sync now and
 * have a removed column made again.
 *
 * WHO: the accepted OWNER and TEACHERs of the class. The gate is
 * `requireClassroomStaff`, then `rosterViewer`, the one rule the MCP's
 * `lti_roster_*`, `lti_grade_sync_status` and `lti_course_sync` tools read: it
 * counts accepted memberships only, so a pending invite is refused (recorded
 * as `role`). ASSISTANTs are refused by the gate: the roster names every LMS
 * learner and matching decides whose grades reach the LMS, a decision for
 * the people who run the class. Only the OWNER gets each learner's LMS email
 * and the drop proposals, whose "Remove from class" posts the Students page's
 * own removal (owner-only, decided and recorded there).
 *
 * View as: the screen reads as the viewed person, read-only; its actions
 * are refused and recorded as `impersonating`. A LOCKED classroom is
 * read-only for a TEACHER (the mutation gate, recorded before it), read on
 * the accepted role `rosterViewer` answers, as every later refusal is
 * recorded. A pick of anyone but the account an LMS user opened the class as
 * is refused as invalid input, recorded nowhere.
 *
 * Audit: each load records one VIEW row for the data it shows (the roster as
 * `LTI_ROSTER`, the sync state as `LTI_GRADE`: other people's data, ids
 * only), none for a HEAD request. A match, a sync request and a
 * column made again are recorded by the service for the actor the action
 * passes; the route writes none. Each row records the accepted role
 * `rosterViewer` answers, as the refusals do. A row or course link of another classroom answers like a missing
 * one and is recorded as `other_classroom`.
 */

import { useState } from 'react';
import { data, Link, useLocation, useParams, useSearchParams } from 'react-router';
import { App, Modal, Segmented, Select, Switch, type SelectProps } from 'antd';
import dayjs from 'dayjs';
import * as ltiGradebook from '@classmoji/services/lti-gradebook';
import { Button, Panel, Pill, type PillHue } from '@classmoji/ui-components';
import { canMutateClassroom } from '@classmoji/auth/predicates';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';
import { reportError } from '@classmoji/utils/error-report';

import { BackNavLink, EmptyState, PageTitle } from '~/components';
import { ActionTypes } from '~/constants';
import { useGlobalFetcher } from '~/hooks';
import { memberPickerLabels } from '~/utils/memberPickerLabels';
import { auditActor } from '~/utils/auditActor.server';
import { namedAction } from '~/utils/namedAction.server';
import { recordView } from '~/utils/viewAudit.server';
import { assertClassroomMutationAllowed, requireClassroomStaff } from '~/utils/routeAuth.server';
import type { Route } from './+types/route';

/** The surface a refusal is recorded under. */
const REFUSAL_TOOL = 'web:grades.lms';

const NOT_STAFF = "Only the class's accepted owners and teachers can use this screen.";

type View = 'roster' | 'sync';

/** The gate both the loader and the action run: staff, then the accepted roles' rule. */
async function lmsGate(request: Request, classSlug: string, action: string) {
  const gate = await requireClassroomStaff(request, classSlug, {
    resourceType: 'LTI_ROSTER',
    action,
  });
  const viewer = await ltiGradebook.rosterViewer({
    classroomId: gate.classroom.id,
    userId: gate.userId,
  });
  const caller = {
    userId: gate.userId,
    classroom: gate.classroom,
    role: gate.membership?.role,
    impersonatedBy: gate.impersonatedBy ?? null,
  };
  // The screen acts as the accepted role `rosterViewer` answers: its change
  // and view rows record that role, as its refusals do.
  const acting = { ...gate, membership: viewer.role ? { role: viewer.role } : null };
  return { gate, viewer, caller, acting };
}

const param = (value: string | null) => (value && value.length <= 100 ? value : undefined);

export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
  const { gate, viewer, caller, acting } = await lmsGate(request, params.class!, 'view_lms_roster');
  if (!viewer.canRead) {
    if (request.method !== 'HEAD') {
      await recordRefusal(request, caller, {
        tool: REFUSAL_TOOL,
        reason: 'role',
      });
    }
    throw new Response('Forbidden', { status: 403 });
  }
  const classroomId = gate.classroom.id;
  const search = url.searchParams;
  const view: View = search.get('view') === 'sync' ? 'sync' : 'roster';
  const courseLinkId = param(search.get('link'));
  const matchParam = search.get('match');
  const match = ltiGradebook.isRosterMatch(matchParam) ? matchParam : undefined;
  const assignmentId = param(search.get('assignment'));
  const cursor = param(search.get('cursor'));
  const refusedOnly = search.get('refused') === '1';

  const courseLinks = await ltiGradebook.courseLinksForStaff(classroomId);
  const base = {
    courseLinks,
    view,
    filters: {
      courseLinkId: courseLinkId ?? null,
      match: match ?? null,
      assignmentId: assignmentId ?? null,
      refusedOnly,
    },
    isOwner: viewer.isOwner,
    // The buttons work only where the action would: not under View as, and
    // the classroom writable for the viewer's accepted role.
    impersonating: !!gate.impersonatedBy,
    writable:
      !gate.impersonatedBy &&
      !!viewer.role &&
      canMutateClassroom({ status: gate.classroom.status, role: viewer.role }),
  };

  if (view === 'sync') {
    const [sync, assignments] = await Promise.all([
      ltiGradebook.gradeSyncStatus({
        classroomId,
        viewer,
        courseLinkId,
        assignmentId,
        refusedOnly,
        cursor,
      }),
      ltiGradebook.gradeSyncAssignments(classroomId),
    ]);
    // The MCP's row for the same read (`lti_grade_sync_status`).
    await recordView(request, acting, {
      resourceType: 'LTI_GRADE',
      tool: 'web:grades.lms.sync_state',
      ...ltiGradebook.gradebookReadAudit(classroomId, { courseLinkId, assignmentId, refusedOnly }),
    });
    return { ...base, roster: null, students: [], sync, assignments };
  }

  const [roster, students] = await Promise.all([
    ltiGradebook.rosterForStaff({
      classroomId,
      viewer,
      courseLinkId,
      match,
      cursor,
    }),
    ltiGradebook.matchableStudents(classroomId, { withEmails: viewer.isOwner }),
  ]);
  // The MCP's row for the same read (`lti_roster_list`).
  await recordView(request, acting, {
    resourceType: 'LTI_ROSTER',
    tool: 'web:grades.lms.roster',
    ...ltiGradebook.gradebookReadAudit(classroomId, { courseLinkId, match }),
  });
  return { ...base, roster, students, sync: null, assignments: [] };
};

const text = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : null);

export const action = async ({ params, request }: Route.ActionArgs) => {
  const { gate, viewer, caller, acting } = await lmsGate(
    request,
    params.class!,
    'modify_lms_roster'
  );
  const { classroom } = gate;
  if (!viewer.canRead) {
    await recordRefusal(request, caller, {
      tool: REFUSAL_TOOL,
      reason: 'role',
    });
    return data({ error: NOT_STAFF }, { status: 403 });
  }
  // A match decides whose grades reach the LMS: no change here is made by a
  // platform admin viewing as staff.
  if (gate.impersonatedBy) {
    await recordRefusal(request, caller, {
      tool: REFUSAL_TOOL,
      reason: 'impersonating',
    });
    return data(
      { error: "Changes aren't available while viewing as another user." },
      { status: 403 }
    );
  }
  // The mutation rule reads the accepted role the screen acts as
  // (`rosterViewer`), and so does every refusal recorded from here on.
  const actingCaller = { ...caller, role: viewer.role };
  await recordMutationRefusal(request, actingCaller, REFUSAL_TOOL);
  assertClassroomMutationAllowed({
    status: classroom.status,
    role: viewer.role!,
  });

  const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;

  /** A refusal of the service, answered with its sentence; another error is thrown on. */
  const refused = async (error: unknown, action: string) => {
    if (!(error instanceof ltiGradebook.LtiGradebookRefusal)) throw error;
    if (error.code === 'not_found') {
      if (error.foreign) {
        await recordRefusal(request, actingCaller, {
          tool: REFUSAL_TOOL,
          reason: 'other_classroom',
        });
      }
      return data({ error: error.message, action }, { status: 404 });
    }
    if (error.code === 'not_eligible' || error.code === 'gradebook_off') {
      await recordRefusal(request, actingCaller, {
        tool: REFUSAL_TOOL,
        reason: 'feature_off',
      });
      return data({ error: error.message, action }, { status: 403 });
    }
    if (error.code === 'self') {
      await recordRefusal(request, actingCaller, { tool: REFUSAL_TOOL, reason: 'self' });
      return data({ error: error.message, action }, { status: 403 });
    }
    // Invalid input, answered with its sentence and recorded nowhere: among
    // them a pick of anyone but the account the LMS user opened the class as
    // (`launch_paired`).
    return data({ error: error.message, action }, { status: 400 });
  };

  return namedAction(request, {
    async match() {
      const memberId = text(body.member_id);
      const kind = body.change;
      const userId = text(body.user_id);
      if (
        !memberId ||
        (kind !== 'confirm' && kind !== 'pick' && kind !== 'unmatch') ||
        (kind === 'pick' && !userId)
      ) {
        return data(
          {
            error: 'Name a roster row and the change.',
            action: ActionTypes.MATCH_LTI_ROSTER,
          },
          { status: 400 }
        );
      }
      const change: ltiGradebook.MatchChange =
        kind === 'pick' ? { kind, userId: userId! } : { kind };
      try {
        await ltiGradebook.matchRosterMember({
          classroomId: classroom.id,
          memberId,
          change,
          callerId: gate.userId,
          actor: await auditActor(request, acting, 'web:grades.lms.match'),
        });
        return {
          success: kind === 'unmatch' ? 'Match undone' : 'Learner matched',
          action: ActionTypes.MATCH_LTI_ROSTER,
        };
      } catch (error: unknown) {
        return refused(error, ActionTypes.MATCH_LTI_ROSTER);
      }
    },

    async sync() {
      const courseLinkId = text(body.course_link_id);
      if (!courseLinkId) {
        return data(
          {
            error: 'No course link was named.',
            action: ActionTypes.SYNC_LTI_COURSE,
          },
          { status: 400 }
        );
      }
      const actor = await auditActor(request, acting, 'web:grades.lms.sync');
      try {
        const { repeated } = await ltiGradebook.requestCourseSync({
          classroomId: classroom.id,
          courseLinkId,
          actor,
        });
        return {
          success: repeated ? 'A sync of this course already started' : 'Course sync started',
          action: ActionTypes.SYNC_LTI_COURSE,
        };
      } catch (error: unknown) {
        // A start Trigger refused: the request is answered with its sentence.
        // Any other failure is thrown on, never named as this one.
        if (error instanceof ltiGradebook.CourseSyncNotStarted) {
          reportError(error.cause ?? error, {
            surface: 'web.grades_lms.sync',
            tags: { course_link_id: courseLinkId },
          });
          return data(
            { error: error.message, action: ActionTypes.SYNC_LTI_COURSE },
            { status: 503 }
          );
        }
        return refused(error, ActionTypes.SYNC_LTI_COURSE);
      }
    },

    async remake() {
      const courseLinkId = text(body.course_link_id);
      const columnId = text(body.column_id);
      if (!courseLinkId || !columnId) {
        return data(
          { error: 'Name a removed column.', action: ActionTypes.REMAKE_LTI_COLUMN },
          { status: 400 }
        );
      }
      try {
        const { syncStarted } = await ltiGradebook.remakeColumns({
          classroomId: classroom.id,
          courseLinkId,
          columnIds: [columnId],
          actor: await auditActor(request, acting, 'web:grades.lms.remake'),
        });
        return {
          success: syncStarted
            ? 'Course sync started: the column will be made again'
            : 'The column will be made again at the next course sync',
          action: ActionTypes.REMAKE_LTI_COLUMN,
        };
      } catch (error: unknown) {
        return refused(error, ActionTypes.REMAKE_LTI_COLUMN);
      }
    },
  });
};

// ─── Screen ───────────────────────────────────────────────────────────────────

const MATCHES: Record<string, { label: string; hue: PillHue }> = {
  launch: { label: 'Launched', hue: 'mint' },
  confirmed: { label: 'Confirmed', hue: 'mint' },
  proposed: { label: 'Proposed', hue: 'indigo' },
  conflict: { label: 'Needs review', hue: 'amber' },
  none: { label: 'Not matched', hue: 'neutral' },
};

/** A row's match pill: a conflict with several candidates says so; a match to a pending invite, that it sends once they accept. */
const matchPill = (row: { match: string; candidates: unknown[]; invite_pending?: boolean }) =>
  row.invite_pending
    ? {
        label: `${MATCHES[row.match]?.label ?? 'Matched'}: sends once they accept`,
        hue: 'honey' as PillHue,
      }
    : row.match === 'conflict' && row.candidates.length > 1
      ? { label: 'Several matches', hue: 'amber' as const }
      : (MATCHES[row.match] ?? MATCHES.none!);

/** Each reason a course link's columns can be neither found again nor made, in its own sentence. */
const COLUMN_BLOCKS: Record<ltiGradebook.ColumnBlock, string> = {
  not_canvas: 'Gradebook columns are for Canvas courses.',
  class_not_open: 'The class is not active.',
  not_set_up: 'The course link is not approved, or its platform is turned off.',
  gradebook_off:
    'Gradebook sync is off for this course. The class owner can turn it on in Settings → LTI.',
};

const SYNC_ERRORS: Record<string, string> = {
  no_roster_endpoint: 'The LMS offers no roster for this course.',
  no_lineitems_endpoint: 'The LMS offers no gradebook for this course.',
  refused: 'The LMS refused the last sync.',
  unreachable: 'The LMS could not be reached at the last sync.',
  no_tool_key: 'Classmoji has no signing key set up.',
  roster_write_failed: 'The roster read at the last sync could not be saved.',
};

const MATCH_FILTERS = [
  { value: '', label: 'Every learner' },
  { value: 'none', label: 'Not matched' },
  { value: 'proposed', label: 'Proposed' },
  { value: 'conflict', label: 'Needs review' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'launch', label: 'Launched' },
];

type When = string | Date | null | undefined;
const when = (value: When) => (value ? dayjs(value).format('MMM D, YYYY h:mm A') : null);
const score = (value: number | null) =>
  value === null ? 'Cleared' : `${Number(value.toFixed(1))}`;
const personName = (person: { name: string | null } | null) =>
  person ? person.name || 'Unnamed student' : null;

/** A course link as the screen names it: the platform and the course key. */
const courseName = (link: { platform: string; course_key: string }) =>
  `${link.platform} · ${link.course_key}`;

const TH = 'py-2 pr-4 font-medium';
const TD = 'py-2 pr-4 align-top';

const GradebookLms = ({ loaderData }: Route.ComponentProps) => {
  const {
    courseLinks,
    view,
    filters,
    roster,
    students,
    sync,
    assignments,
    isOwner,
    impersonating,
    writable,
  } = loaderData;
  const { class: classSlug } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const { fetcher, notify } = useGlobalFetcher();
  const { modal } = App.useApp();
  const [picking, setPicking] = useState<NonNullable<typeof roster>['rows'][number] | null>(null);
  const [pickedId, setPickedId] = useState<string | undefined>(undefined);

  // The role prefix this screen is served under (`admin` or `teacher`).
  const prefix = useLocation().pathname.split('/')[1];
  const self = `/${prefix}/${classSlug}/grades/lms`;

  const post = (intent: string, actionType: string, message: string, payload: object) => {
    notify(actionType, message);
    fetcher!.submit(payload as never, {
      method: 'POST',
      encType: 'application/json',
      action: `${self}?/${intent}`,
    });
  };

  /** The URL with `changes` applied; any change but a page drops the cursor. */
  const withParams = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(searchParams);
    if (!('cursor' in changes)) next.delete('cursor');
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    const query = next.toString();
    return query ? `?${query}` : '';
  };
  const go = (changes: Record<string, string | null>) =>
    setSearchParams(new URLSearchParams(withParams(changes).slice(1)));

  const confirmMatch = (row: NonNullable<typeof roster>['rows'][number]) =>
    post('match', ActionTypes.MATCH_LTI_ROSTER, 'Matching…', {
      member_id: row.id,
      change: 'confirm',
    });

  const confirmUnmatch = (row: NonNullable<typeof roster>['rows'][number]) =>
    modal.confirm({
      title: 'Undo this match?',
      content: `${row.lms_name || 'This learner'} is no longer matched to ${personName(row.student ?? row.candidates[0] ?? null) ?? 'a student'}. Their grades stop going to this course's gradebook columns; scores already sent stay in the LMS.`,
      okText: 'Undo match',
      okButtonProps: { danger: true },
      onOk: () =>
        post('match', ActionTypes.MATCH_LTI_ROSTER, 'Undoing the match…', {
          member_id: row.id,
          change: 'unmatch',
        }),
    });

  const confirmRemake = (column: NonNullable<typeof sync>['removed_columns'][number]) =>
    modal.confirm({
      title: 'Make this column again?',
      content: `Classmoji makes a new gradebook column for ${column.assignment.title} in the Canvas course and sends its scores there. If the removed column is restored in Canvas later, Classmoji sends it nothing.`,
      okText: 'Make again',
      onOk: () =>
        post('remake', ActionTypes.REMAKE_LTI_COLUMN, 'Making the column again…', {
          course_link_id: column.course_link_id,
          column_id: column.id,
        }),
    });

  const confirmRemove = (row: NonNullable<typeof roster>['rows'][number]) =>
    modal.confirm({
      title: 'Remove this student from the class?',
      content: `${personName(row.student)} dropped the LMS course. Removing them takes them off this class's roster, as the Students page does.`,
      okText: 'Remove',
      okButtonProps: { danger: true },
      onOk: () => {
        notify(ActionTypes.REMOVE_USER, 'Removing student…');
        fetcher!.submit({ user: { id: row.student!.id } } as never, {
          method: 'POST',
          encType: 'application/json',
          action: `/admin/${classSlug}/students?/removeStudent`,
        });
      },
    });

  const pickOptions: SelectProps['options'] = (() => {
    if (!picking) return [];
    const candidateIds = new Set(picking.candidates.map(c => c.id));
    const others = students.filter(s => !candidateIds.has(s.id));
    const labels = memberPickerLabels([...picking.candidates, ...others]);
    const first = picking.candidates.map(c => ({ value: c.id, label: labels.get(c.id)! }));
    const rest = others.map(s => ({ value: s.id, label: labels.get(s.id)! }));
    return first.length > 0
      ? [
          { label: 'Possible matches', options: first },
          { label: 'Every student', options: rest },
        ]
      : rest;
  })();

  const shownLinks = filters.courseLinkId
    ? courseLinks.filter(l => l.id === filters.courseLinkId)
    : courseLinks;
  // Each sync row names its course while every course's rows are listed.
  const courseOf = new Map(courseLinks.map(l => [l.id, courseName(l)]));
  const namesCourse = !filters.courseLinkId && courseLinks.length > 1;
  const linkOf = new Map(courseLinks.map(l => [l.id, l]));
  // A column is found again or made only on a link that syncs with gradebook sync on.
  const makesColumns = (linkId: string) => {
    const link = linkOf.get(linkId);
    return !!link && link.syncs && link.gradebook_sync;
  };
  /** Where an item was unpublished or removed: Canvas, or the platform's name. */
  const lmsName = (linkId: string) => {
    const link = linkOf.get(linkId);
    return !link ? 'the LMS' : link.canvas ? 'Canvas' : link.platform;
  };
  /** What a removed column's row says can be done: how to restore it, or every reason neither can happen. */
  const removedColumnNote = (linkId: string) => {
    if (makesColumns(linkId)) {
      return 'Restore it in Canvas (Settings → Restore Deleted Items, or the course address followed by /undelete) and Classmoji sends to it again, or make a new column.';
    }
    const blocks = linkOf.get(linkId)?.column_blocks ?? [];
    const reasons =
      blocks.length > 0
        ? blocks.map(b => COLUMN_BLOCKS[b]).join(' ')
        : 'This course does not sync.';
    return `${reasons} Classmoji can neither find the column again nor make a new one.`;
  };

  return (
    <div className="min-h-full relative">
      <div className="mt-2 mb-1">
        <BackNavLink to={`/${prefix}/${classSlug}/grades`}>Gradebook</BackNavLink>
      </div>
      <div className="flex items-center justify-between gap-3 mb-4">
        <PageTitle className="shrink-0">LMS</PageTitle>
        <div className="flex items-center gap-3 min-w-0">
          {courseLinks.length > 1 && (
            <Select
              aria-label="Course"
              className="w-64"
              value={filters.courseLinkId ?? ''}
              onChange={value => go({ link: value || null })}
              options={[
                { value: '', label: 'Every course' },
                ...courseLinks.map(l => ({ value: l.id, label: courseName(l) })),
              ]}
            />
          )}
          <Segmented<View>
            size="small"
            value={view}
            onChange={value => go({ view: value === 'sync' ? 'sync' : null })}
            options={[
              { value: 'roster', label: 'Roster' },
              { value: 'sync', label: 'Grade sync' },
            ]}
          />
        </div>
      </div>

      <Panel className="p-5 sm:p-6 min-h-[calc(100vh-10rem)]">
        {!writable && (
          <p className="mb-4 rounded-xl bg-indigo-bg px-4 py-3 text-sm text-indigo-ink ring-1 ring-indigo-bord">
            {impersonating
              ? 'You are viewing as another user: this screen is read-only.'
              : 'This class is read-only for you: matches, syncs and columns cannot be changed.'}
          </p>
        )}

        {courseLinks.length === 0 ? (
          <EmptyState
            title="No LMS course is linked"
            line="A course is linked when its instructor launches Classmoji from the LMS."
          />
        ) : (
          <>
            <ul className="mb-6 space-y-3">
              {shownLinks.map(link => (
                <li
                  key={link.id}
                  className="flex items-center justify-between gap-3 rounded-xl bg-paper px-4 py-3 ring-1 ring-line"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-ink-1">{link.platform}</span>
                      <span className="font-mono text-sm text-ink-2">{link.course_key}</span>
                      <Pill hue={link.syncs ? 'mint' : 'neutral'}>
                        {link.syncs ? 'Syncing' : 'Not syncing'}
                      </Pill>
                      {link.sync_error && <Pill hue="rose">Last sync failed</Pill>}
                    </div>
                    <div className="mt-1 text-sm text-ink-3">
                      {link.syncs
                        ? link.gradebook_sync
                          ? 'Roster and gradebook columns.'
                          : 'Roster only.'
                        : !link.canvas
                          ? 'Roster sync is for Canvas courses; grades still go to items launched from the LMS.'
                          : link.sync_blocks.map(b => COLUMN_BLOCKS[b]).join(' ')}{' '}
                      {link.synced_at
                        ? `Last complete sync ${when(link.synced_at)}.`
                        : link.syncs
                          ? 'No complete sync yet.'
                          : ''}
                      {link.sync_error && ` ${SYNC_ERRORS[link.sync_error] ?? ''}`}
                    </div>
                  </div>
                  {link.syncs && (
                    <Button
                      className="shrink-0"
                      disabled={!writable}
                      onClick={() =>
                        post('sync', ActionTypes.SYNC_LTI_COURSE, 'Starting a sync…', {
                          course_link_id: link.id,
                        })
                      }
                    >
                      Sync now
                    </Button>
                  )}
                </li>
              ))}
            </ul>

            {view === 'roster' && roster && (
              <>
                <div className="mb-3 flex items-center justify-between gap-3">
                  <div className="text-sm text-ink-3">
                    {roster.count === 1 ? '1 learner' : `${roster.count} learners`}
                  </div>
                  <Select
                    aria-label="Match"
                    className="w-52"
                    value={filters.match ?? ''}
                    onChange={value => go({ match: value || null })}
                    options={MATCH_FILTERS}
                  />
                </div>
                {roster.rows.length === 0 ? (
                  <EmptyState
                    title="No learners here"
                    line="The roster fills in when Classmoji syncs a Canvas course."
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="text-xs text-ink-3">
                        <tr className="border-b border-line">
                          <th className={TH}>LMS learner</th>
                          <th className={TH}>Match</th>
                          <th className={TH}>Student</th>
                          <th className={TH}>In the course</th>
                          <th className="py-2 font-medium" aria-label="Actions" />
                        </tr>
                      </thead>
                      <tbody>
                        {roster.rows.map(row => {
                          const shown = matchPill(row);
                          const student = row.student ?? row.proposed;
                          // Staff's match a launch or a role change set aside.
                          const held = row.match === 'conflict' && !!row.confirmed_at;
                          return (
                            <tr key={row.id} className="border-b border-line last:border-0">
                              <td className={TD}>
                                <div className="text-ink-1">{row.lms_name || 'No name'}</div>
                                {'lms_email' in row && row.lms_email && (
                                  <div className="text-xs text-ink-3">
                                    {row.lms_email}
                                    {row.match === 'proposed' && ' (unverified)'}
                                  </div>
                                )}
                              </td>
                              <td className={TD}>
                                <div className="flex flex-wrap gap-1.5">
                                  <Pill hue={shown.hue}>{shown.label}</Pill>
                                  {row.match === 'proposed' && row.proposal_flagged && (
                                    <Pill hue="amber">Launched as another learner</Pill>
                                  )}
                                </div>
                              </td>
                              <td className={`${TD} text-ink-2`}>
                                {row.match === 'conflict'
                                  ? (() => {
                                      const labels = memberPickerLabels(row.candidates);
                                      return row.candidates.map(c => labels.get(c.id)).join(', ');
                                    })()
                                  : (personName(student) ?? '—')}
                              </td>
                              <td className={TD}>
                                {row.dropped_at ? (
                                  <span className="text-ink-2">
                                    <Pill hue="rose">Dropped</Pill>{' '}
                                    <span className="text-xs text-ink-3">
                                      {when(row.dropped_at)}
                                    </span>
                                  </span>
                                ) : (
                                  <span className="text-ink-3">Enrolled</span>
                                )}
                              </td>
                              <td className="py-2 text-right align-top">
                                <div className="flex justify-end gap-2">
                                  {row.match === 'proposed' && (
                                    <Button disabled={!writable} onClick={() => confirmMatch(row)}>
                                      Confirm
                                    </Button>
                                  )}
                                  {(row.match === 'proposed' ||
                                    row.match === 'conflict' ||
                                    row.match === 'none') && (
                                    <Button
                                      disabled={!writable}
                                      onClick={() => {
                                        setPickedId(undefined);
                                        setPicking(row);
                                      }}
                                    >
                                      Pick student
                                    </Button>
                                  )}
                                  {(row.match === 'confirmed' || held) && (
                                    <Button
                                      disabled={!writable}
                                      onClick={() => confirmUnmatch(row)}
                                    >
                                      Undo match
                                    </Button>
                                  )}
                                  {isOwner && 'drop_proposed' in row && row.drop_proposed && (
                                    <Button
                                      variant="danger"
                                      disabled={!writable}
                                      onClick={() => confirmRemove(row)}
                                    >
                                      Remove from class
                                    </Button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                <Pager cursor={roster.next_cursor} withParams={withParams} />
                <p className="mt-3 text-xs text-ink-3">
                  A learner who launched Classmoji from the LMS is matched by that launch; undo it
                  from the Students page. A proposed match comes from a verified email and waits for
                  staff to confirm it.
                </p>
              </>
            )}

            {view === 'sync' && sync && (
              <>
                <div className="mb-3 flex flex-wrap items-center justify-end gap-3 text-sm text-ink-2">
                  {assignments.length > 0 && (
                    <Select
                      aria-label="Assignment"
                      className="w-64"
                      value={filters.assignmentId ?? ''}
                      onChange={value => go({ assignment: value || null })}
                      options={[
                        { value: '', label: 'Every assignment' },
                        ...assignments.map(a => ({ value: a.id, label: a.title })),
                      ]}
                    />
                  )}
                  <span className="flex items-center gap-2">
                    <Switch
                      size="small"
                      checked={filters.refusedOnly}
                      aria-label="Refused only"
                      onChange={checked => go({ refused: checked ? '1' : null })}
                    />
                    Refused by the LMS only
                  </span>
                </div>
                {sync.removed_columns.length > 0 && (
                  <section aria-label="Columns removed in Canvas" className="mb-6">
                    <ul className="space-y-3">
                      {sync.removed_columns.map(column => (
                        <li
                          key={column.id}
                          className="flex items-center justify-between gap-3 rounded-xl bg-paper px-4 py-3 ring-1 ring-line"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-ink-1">
                                {column.assignment.title}
                              </span>
                              <Pill hue="rose">Removed in Canvas</Pill>
                              {namesCourse && (
                                <span className="text-xs text-ink-3">
                                  {courseOf.get(column.course_link_id)}
                                </span>
                              )}
                            </div>
                            <div className="mt-1 text-sm text-ink-3">
                              Nothing is sent to this column.{' '}
                              {removedColumnNote(column.course_link_id)}
                            </div>
                          </div>
                          <Button
                            className="shrink-0"
                            disabled={!writable || !makesColumns(column.course_link_id)}
                            onClick={() => confirmRemake(column)}
                          >
                            Make again
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                {sync.rows.length === 0 ? (
                  <EmptyState
                    title="Nothing to show"
                    line={
                      filters.refusedOnly
                        ? 'The LMS has refused no score.'
                        : 'Grades appear here once a student’s work has a place in the LMS.'
                    }
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="text-xs text-ink-3">
                        <tr className="border-b border-line">
                          <th className={TH}>Item</th>
                          <th className={TH}>Student</th>
                          <th className={TH}>Goes to</th>
                          <th className={TH}>Last sent</th>
                          <th className="py-2 font-medium">Refused</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sync.rows.map(row => (
                          <tr key={row.id} className="border-b border-line last:border-0">
                            <td className={`${TD} text-ink-1`}>
                              {row.assignment?.title ?? row.page?.title ?? '—'}
                            </td>
                            <td className={`${TD} text-ink-2`}>{personName(row.student)}</td>
                            <td className={TD}>
                              <div className="flex flex-wrap gap-1.5">
                                <Pill hue={row.source === 'column' ? 'indigo' : 'neutral'}>
                                  {row.source === 'column' ? 'Gradebook column' : 'Launched item'}
                                </Pill>
                                {row.column_gone && <Pill hue="rose">Removed in Canvas</Pill>}
                              </div>
                              {namesCourse && (
                                <div className="mt-1 text-xs text-ink-3">
                                  {courseOf.get(row.course_link_id)}
                                </div>
                              )}
                            </td>
                            <td className={`${TD} text-ink-2`}>
                              {row.last_sent_at ? (
                                <>
                                  {score(row.last_score_sent)}
                                  <div className="text-xs text-ink-3">{when(row.last_sent_at)}</div>
                                </>
                              ) : (
                                <span className="text-ink-3">Not sent yet</span>
                              )}
                            </td>
                            <td className="py-2 align-top">
                              {row.refused_at && row.refused_reason === 'gone' ? (
                                <>
                                  <Pill hue="rose">Removed in {lmsName(row.course_link_id)}</Pill>
                                  <div className="text-xs text-ink-3">
                                    {score(row.refused_score)} · {when(row.refused_at)}
                                  </div>
                                </>
                              ) : row.refused_at && row.refused_reason === 'unpublished' ? (
                                <>
                                  <Pill hue="amber">
                                    Unpublished in {lmsName(row.course_link_id)}
                                  </Pill>
                                  <div className="text-xs text-ink-3">
                                    {score(row.refused_score)} · {when(row.refused_at)}
                                  </div>
                                </>
                              ) : row.refused_at ? (
                                <>
                                  <Pill hue="rose">{score(row.refused_score)}</Pill>
                                  <div className="text-xs text-ink-3">{when(row.refused_at)}</div>
                                </>
                              ) : (
                                <span className="text-ink-3">—</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <Pager cursor={sync.next_cursor} withParams={withParams} />
                <p className="mt-3 text-xs text-ink-3">
                  Scores are out of 100. A score the LMS refused is sent again until the LMS accepts
                  it; one refused as unpublished goes through once the assignment is published
                  there. Nothing is sent to a column or launched item removed in the LMS; a
                  student’s scores go to a launched item again once they open it from the LMS.
                </p>
              </>
            )}
          </>
        )}
      </Panel>

      <Modal
        title="Pick a student"
        open={picking !== null}
        okText="Match"
        okButtonProps={{ disabled: !pickedId }}
        onCancel={() => setPicking(null)}
        onOk={() => {
          if (!picking || !pickedId) return;
          post('match', ActionTypes.MATCH_LTI_ROSTER, 'Matching…', {
            member_id: picking.id,
            change: 'pick',
            user_id: pickedId,
          });
          setPicking(null);
        }}
      >
        <p className="mb-3 text-sm text-ink-2">
          Match {picking?.lms_name || 'this learner'} to a student of this class. Their grades then
          go to this course&rsquo;s gradebook columns.
        </p>
        <Select
          aria-label="Student"
          className="w-full"
          showSearch
          optionFilterProp="label"
          placeholder="Student"
          value={pickedId}
          onChange={setPickedId}
          options={pickOptions}
        />
      </Modal>
    </div>
  );
};

function Pager({
  cursor,
  withParams,
}: {
  cursor: string | null;
  withParams: (changes: Record<string, string | null>) => string;
}) {
  const [searchParams] = useSearchParams();
  const paged = searchParams.has('cursor');
  if (!cursor && !paged) return null;
  return (
    <div className="mt-3 flex justify-end gap-3 text-sm">
      {paged && (
        <Link className="text-ink-2 hover:text-ink-0" to={withParams({ cursor: null })}>
          First page
        </Link>
      )}
      {cursor && (
        <Link className="text-ink-2 hover:text-ink-0" to={withParams({ cursor })}>
          Next page
        </Link>
      )}
    </div>
  );
}

export default GradebookLms;
