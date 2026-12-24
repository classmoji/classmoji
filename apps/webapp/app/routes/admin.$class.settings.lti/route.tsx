/**
 * Settings → LTI: the OWNER connects this class to courses in an LMS
 * (Coursera, Canvas) over LTI 1.3. They register the client ID and deployment
 * ID their LMS gave Classmoji (an install), withdraw an install of theirs
 * that is still waiting for its first launch, see their installs and this
 * class's course links with their state, unbind a course and switch its
 * embedded reader and (Canvas) its gradebook sync, and copy the URLs the LMS
 * asks for. The roster and grade sync themselves are on Gradebook → LMS
 * (`admin.$class.grades_.lms`).
 *
 * WHO: the OWNER (`requireClassroomAdmin`), then the one LTI rule both this
 * screen and the MCP's `lti_*` tools read, `ltiSetupRefusal`:
 *   - `not_available` (LTI setup is for platform admins only, `LTI_ADMINS_ONLY`): a 404,
 *     as if the screen did not exist, recording nothing;
 *   - `not_accepted` (an OWNER whose invite is not accepted): refused and
 *     recorded as `role` (owner setup is an accepted owner's);
 *   - `classroom_not_open` (not ACTIVE, archived or an example): the screen
 *     shows the class's course links and unlinks them, so the class lets go of
 *     its LMS course; every other action is refused and recorded as
 *     `feature_off` (LTI is not available in this classroom).
 * Every action is also refused under View as (`impersonating`). Teachers do
 * not get this screen: no /teacher re-export.
 *
 * A course is linked only by a launch from the LMS course, which
 * proves its instructor controls it: nothing here links one.
 *
 * Audit: the LTI service writes each change's `LTI_CONNECTION` row for the
 * actor the action passes; the route writes none. The loader reads the
 * caller's own installs and this class's course links (settings), recorded by
 * nobody, except under View as: a platform admin reading the owner's LTI
 * setup writes a VIEW row (`recordView`), as any read of another person's
 * data does.
 */

import { useState } from 'react';
import { data, useParams } from 'react-router';
import { App, Input, Select, Switch } from 'antd';
import * as lti from '@classmoji/services/lti';
import * as ltiGradebook from '@classmoji/services/lti-gradebook';
import { Button, Pill, type PillHue } from '@classmoji/ui-components';
import { clientIpHeader } from '@classmoji/utils';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';

import { EmptyState, SettingSection } from '~/components';
import { ActionTypes } from '~/constants';
import { useGlobalFetcher } from '~/hooks';
import { useGitWeb } from '~/hooks/useGitWeb';
import { auditActor } from '~/utils/auditActor.server';
import { getActionName, namedAction } from '~/utils/namedAction.server';
import { recordView } from '~/utils/viewAudit.server';
import { assertClassroomMutationAllowed, requireClassroomAdmin } from '~/utils/routeAuth.server';
import type { Route } from './+types/route';
import { CopyField } from './CopyField';
import { courseraInPlay } from './courseraOrganization';
import { LtiPermissions } from './LtiPermissions';
import { fetchPlugin, saveZip } from './pluginDownload';

/** The surface a refusal before any intent is recorded under. */
const REFUSAL_TOOL = 'web:admin.settings.lti';

const NOT_OPEN =
  'LTI is available in a class that is active, not archived and not an example class.';

const notFound = () => new Response('Not Found', { status: 404 });

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const gate = await requireClassroomAdmin(request, params.class!, {
    resourceType: 'LTI_CONNECTION',
    action: 'view_lti_settings',
  });
  const { userId, classroom, membership } = gate;
  const setup = lti.ltiSetupRefusal(userId, classroom, membership);
  // While LTI setup is for platform admins only: answered as if the screen did not exist,
  // recorded nowhere.
  if (setup === 'not_available') throw notFound();
  const viewingAs = Boolean(gate.impersonatedBy);
  if (setup === 'not_accepted') {
    // A HEAD request is answered alike and records nothing.
    if (request.method !== 'HEAD') {
      await recordRefusal(
        request,
        {
          userId,
          classroom,
          role: membership?.role,
          impersonatedBy: gate.impersonatedBy ?? null,
        },
        { tool: 'web:settings.lti.view', reason: lti.LTI_SETUP_REFUSAL_REASONS[setup] }
      );
    }
    // The sentence itself, which the error page shows as it is.
    throw data(lti.LTI_NOT_ACCEPTED_TEXT, { status: 403 });
  }
  const connections = await lti.connectionsForOwner({ userId, classroomId: classroom.id });
  // A platform admin viewing as the owner reads another person's setup: recorded.
  if (viewingAs) {
    await recordView(request, gate, {
      resourceType: 'LTI_CONNECTION',
      tool: 'web:settings.lti.view',
      data: {
        installs: setup ? 0 : connections.installs.length,
        course_links: connections.courseLinks.length,
      },
    });
  }
  // A class that takes no LTI setup: only its course links, to unlink them.
  if (setup) return { open: false as const, viewingAs, courseLinks: connections.courseLinks };
  return { open: true as const, viewingAs, connections };
};

/** The request's client address, as the platform in front of the webapp wrote it. */
const requestIp = (request: Request) => request.headers.get(clientIpHeader())?.trim() || null;

const text = (value: unknown) => (typeof value === 'string' ? value : null);

export const action = async ({ params, request }: Route.ActionArgs) => {
  const gate = await requireClassroomAdmin(request, params.class!, {
    resourceType: 'LTI_CONNECTION',
    action: 'modify_lti_settings',
  });
  const { userId, classroom, membership } = gate;
  const setup = lti.ltiSetupRefusal(userId, classroom, membership);
  if (setup === 'not_available') throw notFound();

  const caller = {
    userId,
    classroom,
    role: membership?.role,
    impersonatedBy: gate.impersonatedBy ?? null,
  };
  // An install is registered in the owner's name and binds their LMS: never
  // done by a platform admin viewing as them.
  if (gate.impersonatedBy) {
    await recordRefusal(request, caller, { tool: REFUSAL_TOOL, reason: 'impersonating' });
    return data(
      { error: "LTI setup isn't available while viewing as another user." },
      { status: 403 }
    );
  }
  if (setup === 'not_accepted') {
    await recordRefusal(request, caller, {
      tool: REFUSAL_TOOL,
      reason: lti.LTI_SETUP_REFUSAL_REASONS.not_accepted,
    });
    return data({ error: lti.LTI_NOT_ACCEPTED_TEXT }, { status: 403 });
  }
  await recordMutationRefusal(request, caller, REFUSAL_TOOL);
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
  // Unlinking is open in a class that takes no other setup: it lets the LMS course go.
  if (setup === 'classroom_not_open' && (await getActionName(new URL(request.url))) !== 'unbind') {
    await recordRefusal(request, caller, {
      tool: REFUSAL_TOOL,
      reason: lti.LTI_SETUP_REFUSAL_REASONS.classroom_not_open,
    });
    return data({ error: NOT_OPEN }, { status: 403 });
  }

  const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;

  /** A refusal of the service, answered with its sentence; another error is thrown on. */
  const refused = async (error: unknown, action: string) => {
    if (
      !(error instanceof lti.LtiRefusal) &&
      !(error instanceof ltiGradebook.LtiGradebookRefusal)
    ) {
      throw error;
    }
    if (error.code === 'not_found') {
      // A course link of another classroom is answered exactly like a missing one.
      if (error.foreign) {
        await recordRefusal(request, caller, { tool: REFUSAL_TOOL, reason: 'other_classroom' });
      }
      return data({ error: error.message, action }, { status: 404 });
    }
    return data({ error: error.message, action }, { status: 400 });
  };

  return namedAction(request, {
    async register() {
      const platformId = text(body.platform_id);
      const clientId = text(body.client_id);
      const deploymentId = text(body.deployment_id);
      const canvasHost = text(body.canvas_host);
      if (!platformId || clientId === null || deploymentId === null) {
        return data(
          {
            error: 'Choose a platform and enter the client ID and deployment ID.',
            action: ActionTypes.REGISTER_LTI_INSTALL,
          },
          { status: 400 }
        );
      }
      try {
        const { created } = await lti.registerInstall(
          { platformId, clientId, deploymentId, canvasHost, userId, ip: requestIp(request) },
          {
            actor: await auditActor(request, gate, 'web:settings.lti.register'),
            classroomId: classroom.id,
          }
        );
        return {
          success: created ? 'Install registered' : 'You already registered this install',
          action: ActionTypes.REGISTER_LTI_INSTALL,
        };
      } catch (error: unknown) {
        return refused(error, ActionTypes.REGISTER_LTI_INSTALL);
      }
    },

    async withdraw() {
      const installId = text(body.install_id);
      if (!installId) {
        return data(
          { error: 'No install was named.', action: ActionTypes.WITHDRAW_LTI_INSTALL },
          { status: 400 }
        );
      }
      try {
        await lti.withdrawInstall({
          installId,
          userId,
          classroomId: classroom.id,
          actor: await auditActor(request, gate, 'web:settings.lti.withdraw'),
        });
        return { success: 'Install withdrawn', action: ActionTypes.WITHDRAW_LTI_INSTALL };
      } catch (error: unknown) {
        return refused(error, ActionTypes.WITHDRAW_LTI_INSTALL);
      }
    },

    async unbind() {
      const linkId = text(body.course_link_id);
      if (!linkId) {
        return data(
          { error: 'No course link was named.', action: ActionTypes.UNBIND_LTI_COURSE },
          { status: 400 }
        );
      }
      try {
        await lti.unbindCourseLink({
          linkId,
          classroomId: classroom.id,
          actor: await auditActor(request, gate, 'web:settings.lti.unbind'),
        });
        return { success: 'Course unlinked', action: ActionTypes.UNBIND_LTI_COURSE };
      } catch (error: unknown) {
        return refused(error, ActionTypes.UNBIND_LTI_COURSE);
      }
    },

    async setEmbedded() {
      const linkId = text(body.course_link_id);
      if (!linkId || typeof body.embedded !== 'boolean') {
        return data(
          { error: 'Name a course link and the setting.', action: ActionTypes.SAVE_LTI_EMBEDDED },
          { status: 400 }
        );
      }
      try {
        await lti.setCourseLinkEmbedded({
          linkId,
          classroomId: classroom.id,
          embedded: body.embedded,
          actor: await auditActor(request, gate, 'web:settings.lti.embedded'),
        });
        return {
          success: body.embedded ? 'Embedded reader on' : 'Embedded reader off',
          action: ActionTypes.SAVE_LTI_EMBEDDED,
        };
      } catch (error: unknown) {
        return refused(error, ActionTypes.SAVE_LTI_EMBEDDED);
      }
    },

    async setGradebookSync() {
      const linkId = text(body.course_link_id);
      if (!linkId || typeof body.gradebook_sync !== 'boolean') {
        return data(
          {
            error: 'Name a course link and the setting.',
            action: ActionTypes.SAVE_LTI_GRADEBOOK_SYNC,
          },
          { status: 400 }
        );
      }
      try {
        const result = await ltiGradebook.setCourseLinkGradebookSync({
          linkId,
          classroomId: classroom.id,
          on: body.gradebook_sync,
          actor: await auditActor(request, gate, 'web:settings.lti.gradebook_sync'),
        });
        return {
          success: !body.gradebook_sync
            ? 'Gradebook sync off'
            : result.started
              ? 'Gradebook sync on: syncing now'
              : (result.syncNote ?? 'Gradebook sync on'),
          action: ActionTypes.SAVE_LTI_GRADEBOOK_SYNC,
        };
      } catch (error: unknown) {
        return refused(error, ActionTypes.SAVE_LTI_GRADEBOOK_SYNC);
      }
    },
  });
};

// ─── Screen ───────────────────────────────────────────────────────────────────

const STATES: Record<string, { label: string; hue: PillHue }> = {
  awaiting_first_launch: { label: 'Waiting for your first launch', hue: 'amber' },
  awaiting_approval: { label: 'Waiting for Classmoji to approve', hue: 'indigo' },
  approved: { label: 'Approved', hue: 'mint' },
  disabled: { label: 'Turned off', hue: 'neutral' },
};

const LEARNER_ACCOUNTS: Record<string, string> = {
  lms_only: 'LMS only',
  classmoji: 'Classmoji accounts',
};

function StatePill({ state }: { state: string }) {
  const known = STATES[state] ?? { label: state, hue: 'neutral' as const };
  return <Pill hue={known.hue}>{known.label}</Pill>;
}

/** What stops a row's launches from above it, in the owner's words (`ltiLaunchStop`). */
function StopPill({ stop, platform }: { stop: lti.LtiLaunchStop | null; platform: string }) {
  if (!stop) return null;
  if (stop === 'install_not_approved') {
    return <Pill hue="indigo">Its install waits for Classmoji to approve</Pill>;
  }
  return (
    <Pill hue="rose">
      {stop === 'platform_off' ? `${platform} is turned off` : 'Its install is turned off'}
    </Pill>
  );
}

/** Where the owner makes the first launch an install waits for. */
function FirstLaunchLine({
  platform,
  canvasHost,
}: {
  platform: { name: string; kind: string };
  canvasHost: string | null;
}) {
  const where =
    platform.kind === 'coursera'
      ? { href: 'https://www.coursera.org', label: 'your Coursera course' }
      : canvasHost
        ? { href: `https://${canvasHost}`, label: canvasHost }
        : null;
  return (
    <p className="text-xs text-ink-3">
      Open Classmoji from{' '}
      {where ? (
        <a
          href={where.href}
          target="_blank"
          rel="noreferrer"
          className="text-ink-1 hover:underline"
        >
          {where.label}
        </a>
      ) : (
        `your course in ${platform.name}`
      )}
      , as the course&rsquo;s instructor.
    </p>
  );
}

/** The Coursera plugin's download (`fetchPlugin`): a refusal's sentence reaches the owner. */
function PluginDownload({ href }: { href: string }) {
  const { message } = App.useApp();
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    const got = await fetchPlugin(href);
    setBusy(false);
    if ('error' in got) message.error(got.error);
    else saveZip(got.zip);
  };
  return (
    <Button onClick={download} disabled={busy}>
      Coursera plugin
    </Button>
  );
}

type CourseLink = Awaited<ReturnType<typeof lti.connectionsForOwner>>['courseLinks'][number];

/** Which LMS course a link names, and its state. */
function CourseLinkName({ link }: { link: CourseLink }) {
  return (
    <div className="flex min-w-48 flex-1 flex-wrap items-center gap-2">
      <span className="font-medium text-ink-1">{link.platform.name}</span>
      {link.course_title && (
        <span className="min-w-0 text-ink-1 break-words">{link.course_title}</span>
      )}
      <span
        className={`min-w-0 font-mono break-all ${link.course_title ? 'text-xs text-ink-3' : 'text-ink-2'}`}
      >
        {link.course_key}
      </span>
      <StatePill state={link.state} />
      <StopPill stop={link.launch_stop} platform={link.platform.name} />
    </div>
  );
}

/** What unlinking a course ends, and what linking it again costs. */
export const unlinkText = (
  link: Pick<CourseLink, 'state' | 'course_title' | 'course_key' | 'platform'>
) => {
  const course = `${link.platform.name} course ${link.course_title ? `${link.course_title} (${link.course_key})` : link.course_key}`;
  if (link.state === 'awaiting_approval') {
    return `${course} is waiting for approval, and that request goes away. Linking the course takes a new launch from it.`;
  }
  return `${course} stops opening this class. Learners who opened it from the LMS are signed out, and scores stop. Students keep their membership and their work. Linking it again takes a new launch from the course and a new approval${
    link.platform.kind === 'canvas'
      ? ', and gradebook sync can then add a second column for an assignment that has its own item in the course'
      : ''
  }.`;
};

const SettingsLti = ({ loaderData }: Route.ComponentProps) => {
  const { viewingAs } = loaderData;
  const { class: classSlug } = useParams();
  const { fetcher } = useGlobalFetcher();
  const { modal } = App.useApp();
  const { terms } = useGitWeb();
  const [platformId, setPlatformId] = useState<string | undefined>(undefined);
  const [clientId, setClientId] = useState('');
  const [deploymentId, setDeploymentId] = useState('');
  const [canvasHost, setCanvasHost] = useState('');

  const where = `${terms.platform} ${terms.org}`;

  const writable = !viewingAs;

  const submit = (intent: string, payload: Record<string, unknown>) =>
    fetcher!.submit(payload as never, {
      method: 'POST',
      encType: 'application/json',
      action: `/admin/${classSlug}/settings/lti?/${intent}`,
    });

  const confirmUnbind = (link: CourseLink) =>
    modal.confirm({
      title: 'Unlink this course?',
      content: unlinkText(link),
      okText: 'Unlink',
      okButtonProps: { danger: true },
      onOk: () => submit('unbind', { course_link_id: link.id }),
    });

  if (!loaderData.open) {
    return (
      <div className="space-y-8">
        <div>
          <h2 className="text-base font-semibold text-ink-0">LTI</h2>
          <p className="mt-3 rounded-xl bg-amber-bg px-4 py-3 text-sm text-amber-ink ring-1 ring-amber-bord">
            {NOT_OPEN}
          </p>
        </div>
        {loaderData.courseLinks.length > 0 && (
          <SettingSection
            title="Linked courses"
            description="Unlink a course to link it to another class."
          >
            <ul className="divide-y divide-line text-sm">
              {loaderData.courseLinks.map(link => (
                <li key={link.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
                  <CourseLinkName link={link} />
                  <Button variant="danger" disabled={!writable} onClick={() => confirmUnbind(link)}>
                    Unlink
                  </Button>
                </li>
              ))}
            </ul>
          </SettingSection>
        )}
      </div>
    );
  }

  const { platforms, installs, courseLinks, otherClassroomsInOrganization, toolUrls, permissions } =
    loaderData.connections;

  // A Canvas install names the school's Canvas address; no other kind has one.
  const pickedKind = platforms.find(p => p.id === platformId)?.kind;
  const canvasChosen = pickedKind === 'canvas';
  const register = () =>
    submit('register', {
      platform_id: platformId ?? '',
      client_id: clientId.trim(),
      deployment_id: deploymentId.trim(),
      ...(canvasChosen ? { canvas_host: canvasHost.trim() } : {}),
    });

  const confirmWithdraw = (install: (typeof installs)[number]) =>
    modal.confirm({
      title: 'Withdraw this install?',
      content: `${install.platform.name} client ID ${install.client_id} is no longer registered for you. Register it again to use it.`,
      okText: 'Withdraw',
      okButtonProps: { danger: true },
      onOk: () => submit('withdraw', { install_id: install.id }),
    });

  return (
    <div className="space-y-8">
      <div>
        <h2 className="text-base font-semibold text-ink-0">LTI</h2>
        <p className="text-sm text-ink-3">
          Connect this class to a course in an LMS, such as Coursera or Canvas, over LTI 1.3.
        </p>
      </div>

      {viewingAs && (
        <p className="rounded-xl bg-indigo-bg px-4 py-3 text-sm text-indigo-ink ring-1 ring-indigo-bord">
          You are viewing as this owner: LTI setup is read-only.
        </p>
      )}

      {courseraInPlay({ pickedKind, installs, courseLinks }) && (
        <SettingSection
          title={`One ${where} per Coursera course`}
          description={`Each Coursera course lives in its own ${where}, used by no other class.`}
        >
          {otherClassroomsInOrganization > 0 && (
            <p className="rounded-xl bg-amber-bg px-4 py-3 text-sm text-amber-ink ring-1 ring-amber-bord">
              {otherClassroomsInOrganization === 1
                ? `Another class uses this ${where}.`
                : `${otherClassroomsInOrganization} other classes use this ${where}.`}{' '}
              A Coursera course needs a {where} of its own.
            </p>
          )}
        </SettingSection>
      )}

      <SettingSection
        title="Tool URLs"
        description="What your LMS asks for when you add Classmoji as an LTI 1.3 tool."
      >
        {toolUrls ? (
          <div className="max-w-2xl space-y-4">
            <CopyField label="Login URL" value={toolUrls.loginUrl} />
            <CopyField label="Redirect URL" value={toolUrls.redirectUrl} />
            <CopyField label="Target link URL" value={toolUrls.targetLinkUrl} />
            <CopyField label="Public keyset URL" value={toolUrls.jwksUrl} />
            <CopyField
              label="Custom field (Canvas)"
              value={toolUrls.canvasCustomFields}
              hint="Canvas only: add it to the tool's custom fields."
            />
            <p className="text-sm text-ink-2">
              In Canvas, set the tool&rsquo;s privacy level to Public, so it shares names and
              emails: a learner can&rsquo;t link a Classmoji account without them. Your
              school&rsquo;s Canvas admin can change it.
            </p>
          </div>
        ) : (
          <p className="text-sm text-ink-3">This server has no address set for its tool URLs.</p>
        )}
      </SettingSection>

      <SettingSection
        title="Permissions"
        description="The LTI Advantage services to turn on for Classmoji when you add it to your LMS."
      >
        <LtiPermissions permissions={permissions} />
      </SettingSection>

      <SettingSection
        title="Register an install"
        description="The client ID and deployment ID your LMS gave Classmoji, and for Canvas your school's Canvas address. Classmoji approves an install after its first launch."
      >
        {platforms.length === 0 ? (
          <p className="text-sm text-ink-3">No LMS platforms are set up yet.</p>
        ) : (
          <div className="flex max-w-2xl flex-col gap-3">
            <Select
              aria-label="Platform"
              placeholder="Platform"
              value={platformId}
              onChange={setPlatformId}
              disabled={!writable}
              options={platforms.map(p => ({ value: p.id, label: p.name }))}
            />
            <Input
              aria-label="Client ID"
              placeholder="Client ID"
              value={clientId}
              onChange={event => setClientId(event.target.value)}
              disabled={!writable}
            />
            <Input
              aria-label="Deployment ID"
              placeholder="Deployment ID"
              value={deploymentId}
              onChange={event => setDeploymentId(event.target.value)}
              disabled={!writable}
            />
            {canvasChosen && (
              <label className="flex flex-col gap-1 text-sm text-ink-2">
                Your Canvas address
                <Input
                  placeholder="canvas.school.edu"
                  value={canvasHost}
                  onChange={event => setCanvasHost(event.target.value)}
                  disabled={!writable}
                  autoComplete="off"
                  spellCheck={false}
                />
                <span className="text-xs text-ink-3">
                  As your browser shows it when you are in Canvas, like canvas.school.edu or
                  school.instructure.com. Open Classmoji from this address for its first launch.
                </span>
              </label>
            )}
            <div>
              <Button
                variant="primary"
                onClick={register}
                disabled={
                  !writable ||
                  !platformId ||
                  !clientId.trim() ||
                  !deploymentId.trim() ||
                  (canvasChosen && !canvasHost.trim())
                }
              >
                Register
              </Button>
            </div>
          </div>
        )}
      </SettingSection>

      <SettingSection
        title="Your installs"
        description="The installs you registered, in any class. One still waiting for its first launch can be withdrawn."
      >
        {installs.length === 0 ? (
          <EmptyState
            title="No installs yet"
            line="Register the client ID and deployment ID your LMS gave Classmoji."
          />
        ) : (
          // One wrapping row per install, not a table: the section is a column
          // of the page, and a wide table clipped its state and Withdraw.
          <ul className="divide-y divide-line text-sm">
            {installs.map(install => (
              <li key={install.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink-1">{install.platform.name}</span>
                    <StatePill state={install.state} />
                    <StopPill stop={install.launch_stop} platform={install.platform.name} />
                  </div>
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
                    <dt className="text-ink-3">Client ID</dt>
                    <dd className="font-mono text-ink-2 break-all">{install.client_id}</dd>
                    <dt className="text-ink-3">Deployment ID</dt>
                    <dd className="font-mono text-ink-2 break-all">{install.deployment_id}</dd>
                    {install.canvas_host && (
                      <>
                        <dt className="text-ink-3">Canvas address</dt>
                        <dd className="font-mono text-ink-2 break-all">{install.canvas_host}</dd>
                      </>
                    )}
                  </dl>
                  {install.state === 'awaiting_first_launch' &&
                    !install.launch_stop &&
                    !install.needs_canvas_host && (
                      <FirstLaunchLine
                        platform={install.platform}
                        canvasHost={install.canvas_host}
                      />
                    )}
                  {install.needs_canvas_host && (
                    <p className="text-xs text-amber-ink">
                      Withdraw this install and register it again with your Canvas address: it
                      can&apos;t make its first launch without one.
                    </p>
                  )}
                </div>
                {install.state === 'awaiting_first_launch' && (
                  <Button
                    variant="danger"
                    disabled={!writable}
                    onClick={() => confirmWithdraw(install)}
                  >
                    Withdraw
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </SettingSection>

      <SettingSection
        title="Linked courses"
        description="LMS courses that open this class. A course is linked when its instructor launches Classmoji from it."
      >
        {courseLinks.length === 0 ? (
          <EmptyState
            title="No courses linked yet"
            line="Launch Classmoji from your LMS course as its instructor to link it."
          />
        ) : (
          // One wrapping row per course link, not a table (as the installs).
          <ul className="divide-y divide-line text-sm">
            {courseLinks.map(link => (
              <li key={link.id} className="space-y-2 py-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <CourseLinkName link={link} />
                  <div className="flex flex-wrap justify-end gap-2">
                    {link.platform.kind === 'coursera' && writable && (
                      <PluginDownload
                        href={`/admin/${encodeURIComponent(classSlug ?? '')}/settings/lti/plugin?link=${encodeURIComponent(link.id)}`}
                      />
                    )}
                    <Button
                      variant="danger"
                      disabled={!writable}
                      onClick={() => confirmUnbind(link)}
                    >
                      Unlink
                    </Button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-ink-3">
                  <span>
                    Learner accounts:{' '}
                    <span className="text-ink-2">
                      {LEARNER_ACCOUNTS[link.learner_accounts] ?? link.learner_accounts}
                    </span>
                  </span>
                  <label className="flex items-center gap-2">
                    <Switch
                      size="small"
                      checked={link.embedded}
                      disabled={!writable}
                      aria-label="Embedded reader"
                      onChange={checked =>
                        submit('setEmbedded', { course_link_id: link.id, embedded: checked })
                      }
                    />
                    Embedded reader
                  </label>
                  {link.platform.kind === 'canvas' ? (
                    <label className="flex items-center gap-2">
                      <Switch
                        size="small"
                        checked={link.gradebook_sync}
                        disabled={!writable}
                        aria-label="Gradebook sync"
                        onChange={checked =>
                          submit('setGradebookSync', {
                            course_link_id: link.id,
                            gradebook_sync: checked,
                          })
                        }
                      />
                      Gradebook sync
                    </label>
                  ) : (
                    <span>Gradebook sync: Canvas only</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-xs text-ink-3">
          With the embedded reader on, an LMS item opens its page, deck, quiz or file upload
          assignment alone, and a link to the whole class opens it with its navigation. With
          gradebook sync on, Classmoji reads the Canvas course&rsquo;s roster and adds a gradebook
          column for each repository, quiz and file upload assignment students can see, unless the
          assignment is already an item in the course. See Gradebook &rarr; LMS.
        </p>
        {courseLinks.some(link => link.platform.kind === 'coursera') && (
          <>
            <p className="mt-2 text-xs text-ink-3">
              The Coursera plugin shows a page or slide deck inside a Coursera item. Upload it once
              in the course&rsquo;s Plugin Manager; each item can then be a plugin item or an LTI
              item. Only LTI items send grades to Coursera.
            </p>
            <p className="mt-2 text-xs text-ink-3">
              In Coursera, set each graded item&rsquo;s &ldquo;Grade to save&rdquo; to &ldquo;Latest
              score&rdquo;. With &ldquo;Highest score&rdquo;, Coursera keeps the old grade when you
              lower one.
            </p>
          </>
        )}
      </SettingSection>
    </div>
  );
};

export default SettingsLti;
