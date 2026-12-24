import * as lti from '@classmoji/services/lti';
import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import type { LtiState } from '~/components/lti';
import { auditListView, platformAuditRow, type PlatformAuditEntry } from '~/utils/audit.server';
import { prisma, requirePlatformAdmin } from '~/utils/db.server';
import {
  launchFields,
  ltiActionError,
  notFound,
  userNames,
  type LaunchField,
} from '~/utils/lti.server';

/**
 * LTI course links: an LMS course bound to a classroom by its owner's bind
 * launch, stored with what that launch showed (`bind_launch`: an LMS
 * name and roles). A platform admin approves it (which sets the classroom's
 * learner-account mode from the link's, once, and removes the course's other
 * pending links), rejects (deletes) a pending one, or turns one off (its
 * launches stop and its sessions end) or on. The screen shows the link's
 * requested mode, the classroom's mode, the bind launch and the install's
 * proof launch.
 *
 * The list names LMS users (the launches) and binders, so each load writes
 * its platform VIEW row before the data goes out (none for HEAD). Each change
 * is saved with its platform row in ONE transaction; the row holds ids, the
 * mode and counts, never a launch or a name.
 */

export interface CourseLinkRow {
  id: string;
  platform: { id: string; name: string };
  install: { id: string; clientId: string; proof: LaunchField[] | null };
  classroom: {
    id: string;
    slug: string;
    name: string;
    /** Why it takes no course link (an approval is refused), or null. */
    closed: 'not active' | 'archived' | 'example class' | null;
    learnerAccounts: 'lms_only' | 'classmoji' | null;
  };
  tenant: string;
  courseKey: string;
  /** The LMS course's title, when its bind launch carried one. */
  courseTitle: string | null;
  learnerAccounts: 'lms_only' | 'classmoji';
  embedded: boolean;
  boundBy: { id: string; name: string } | null;
  approvedBy: string | null;
  bind: LaunchField[] | null;
  approvedAt: string | null;
  state: LtiState;
  /** What stops its launches from above it (its platform or install). */
  stop: lti.LtiLaunchStop | null;
  /** The other classes waiting for this same course: approving one removes their requests. */
  alsoAsked: string[];
  /** The course's waiting requests as this page shows them, posted back with an approval. */
  requestsSeen: string;
  createdAt: string;
}

export async function loadLtiCourseLinks({ request }: LoaderFunctionArgs) {
  const { user: admin } = await requirePlatformAdmin(request);
  const links = await lti.listCourseLinksForAdmin();
  const sameCourse = (a: (typeof links)[number], b: (typeof links)[number]) =>
    a.platform.id === b.platform.id && a.tenant === b.tenant && a.course_key === b.course_key;
  const waiting = links.filter(l => !l.approved_at);
  const requestsFor = (link: (typeof links)[number]) =>
    link.approved_at ? [] : waiting.filter(o => sameCourse(o, link));
  const names = await userNames(links.flatMap(l => [l.bound_by, l.approved_by]));
  const rows = links.map((l): CourseLinkRow => ({
    id: l.id,
    platform: { id: l.platform.id, name: l.platform.name },
    install: {
      id: l.install.id,
      clientId: l.install.client_id,
      proof: launchFields(l.install.proof_launch),
    },
    classroom: {
      id: l.classroom.id,
      slug: l.classroom.slug,
      name: l.classroom.name,
      closed: lti.classTakesLti(l.classroom)
        ? null
        : l.classroom.is_archived
          ? 'archived'
          : l.classroom.is_example
            ? 'example class'
            : 'not active',
      learnerAccounts: l.classroom.lti_learner_accounts,
    },
    tenant: l.tenant,
    courseKey: l.course_key,
    courseTitle: lti.boundCourseTitle(l.bind_launch),
    learnerAccounts: l.learner_accounts,
    embedded: l.embedded,
    boundBy: l.bound_by ? { id: l.bound_by, name: names.get(l.bound_by) ?? 'Unknown' } : null,
    approvedBy: l.approved_by ? (names.get(l.approved_by) ?? null) : null,
    bind: launchFields(l.bind_launch),
    approvedAt: l.approved_at?.toISOString() ?? null,
    state: l.disabled_at ? 'off' : l.approved_at ? 'approved' : 'awaiting_approval',
    stop: lti.ltiLaunchStop(l),
    alsoAsked: requestsFor(l)
      .filter(o => o.id !== l.id)
      .map(o => o.classroom.name),
    requestsSeen: lti.courseRequestsSeen(requestsFor(l)),
    createdAt: l.created_at.toISOString(),
  }));
  await auditListView(request, {
    actorId: admin.id,
    action: 'lti.course_links.view',
    targetType: 'lti_course_links',
    filters: [],
    results: { rows: rows.length, total: rows.length },
  });
  return { rows };
}

export async function ltiCourseLinksAction({ request }: ActionFunctionArgs) {
  const { user: admin } = await requirePlatformAdmin(request);
  const form = await request.formData();
  const intent = String(form.get('intent') ?? '');
  const linkId = String(form.get('linkId') ?? '');
  if (!linkId) return { error: 'No course link named.' };

  try {
    const link = await prisma.ltiCourseLink.findUnique({
      where: { id: linkId },
      select: { classroom_id: true, platform_id: true, install_id: true, disabled_at: true },
    });
    if (!link) return notFound();
    const row = (
      action: PlatformAuditEntry['action'],
      data: Record<string, string | number | boolean | string[]> = {}
    ) =>
      platformAuditRow({
        actorId: admin.id,
        action,
        targetType: 'lti_course_link',
        targetId: linkId,
        classroomId: link.classroom_id,
        data: { platform_id: link.platform_id, install_id: link.install_id, ...data },
      });

    if (intent === 'approve') {
      await lti.approveCourseLink(linkId, admin.id, {
        // Always checked: a form that names none is refused.
        seen: String(form.get('seen') ?? ''),
        // The other classrooms' pending links for this course that the
        // approval deleted, by id, with their classrooms.
        audit: ({ mode, removedPending, removedLinks }) =>
          row('lti.course_link.approve', {
            mode,
            removed_pending: removedPending,
            removed_links: removedLinks.map(l => l.id),
            removed_link_classrooms: [...new Set(removedLinks.map(l => l.classroom_id))],
          }),
      });
      return { ok: true, intent };
    }
    if (intent === 'reject') {
      await lti.rejectCourseLink(linkId, { audit: row('lti.course_link.reject') });
      return { ok: true, intent };
    }
    if (intent === 'disable') {
      const disabled = form.get('disabled') === 'true';
      if (Boolean(link.disabled_at) === disabled) return { ok: true, intent };
      await lti.setCourseLinkDisabled(linkId, disabled, {
        audit: row('lti.course_link.disable', { disabled }),
      });
      return { ok: true, intent };
    }
  } catch (error: unknown) {
    return ltiActionError(error, 'course link');
  }
  return { error: 'Unknown action.' };
}
