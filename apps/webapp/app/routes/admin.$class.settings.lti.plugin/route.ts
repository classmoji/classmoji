/**
 * GET /admin/:class/settings/lti/plugin?link=<course link id>: the Classmoji
 * plugin for one of this class's Coursera course links, as a zip
 * (`courseraPluginZip`), for the course's Plugin Manager.
 *
 * WHO: the course link screen's OWNER (`requireClassroomAdmin`), under the same
 * LTI rule (`ltiSetupRefusal`: a 404 while LTI setup is for platform admins only,
 * refused as `role` for an owner whose invite is not accepted and as
 * `feature_off` in a class that is not open). Refused under View
 * as: the plugin is the owner's setup, as the screen's actions are. A link of
 * another classroom is answered as a missing one and recorded as
 * `other_classroom`; a link of another platform has no plugin (404).
 *
 * Audit: none. The zip holds this webapp's origin and the course link's id,
 * both already on the course link screen, and changes nothing.
 */
import * as lti from '@classmoji/services/lti';
import { recordRefusal } from '@classmoji/auth/refusal-audit';

import { courseraPluginZip } from '~/utils/courseraPlugin.server';
import { requireClassroomAdmin } from '~/utils/routeAuth.server';
import type { Route } from './+types/route';

const TOOL = 'web:settings.lti.plugin';

const answer = (status: number, text: string) =>
  new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });

export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
  const gate = await requireClassroomAdmin(request, params.class!, {
    resourceType: 'LTI_CONNECTION',
    action: 'download_lti_plugin',
  });
  const { userId, classroom, membership } = gate;
  const setup = lti.ltiSetupRefusal(userId, classroom, membership);
  if (setup === 'not_available') return answer(404, 'Not Found');
  // A HEAD request is answered alike and records nothing.
  const record = (reason: 'impersonating' | 'role' | 'feature_off' | 'other_classroom') =>
    request.method === 'HEAD'
      ? Promise.resolve()
      : recordRefusal(request, caller, { tool: TOOL, reason });
  const caller = {
    userId,
    classroom,
    role: membership?.role,
    impersonatedBy: gate.impersonatedBy ?? null,
  };
  if (gate.impersonatedBy) {
    await record('impersonating');
    return answer(403, "The Coursera plugin isn't available while viewing as another user.");
  }
  if (setup === 'not_accepted') {
    await record(lti.LTI_SETUP_REFUSAL_REASONS.not_accepted);
    return answer(403, lti.LTI_NOT_ACCEPTED_TEXT);
  }
  if (setup === 'classroom_not_open') {
    await record(lti.LTI_SETUP_REFUSAL_REASONS.classroom_not_open);
    return answer(
      403,
      'LTI is available in a class that is active, not archived and not an example class.'
    );
  }

  const linkId = url.searchParams.get('link')?.trim();
  if (!linkId) return answer(400, 'Name a course link.');
  let link: { id: string };
  try {
    link = await lti.courseraPluginLink({ linkId, classroomId: classroom.id });
  } catch (error) {
    if (!(error instanceof lti.LtiRefusal) || error.code !== 'not_found') throw error;
    if (error.foreign) await record('other_classroom');
    return answer(404, 'This class has no Coursera course link with that id.');
  }

  const webappOrigin = new URL(process.env.WEBAPP_URL || url.origin).origin;
  const zip = await courseraPluginZip(webappOrigin, link.id);
  return new Response(zip, {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="classmoji-coursera-plugin.zip"',
      'Cache-Control': 'no-store',
    },
  });
};
