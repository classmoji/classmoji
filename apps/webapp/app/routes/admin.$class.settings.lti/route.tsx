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
 *   - `not_available` (LTI is for platform admins only, `LTI_ADMINS_ONLY`): a 404,
 *     as if the screen did not exist, recording nothing;
 *   - `classroom_not_open` (not ACTIVE, archived or an example): refused and
 *     recorded as `feature_off` (LTI is not available in this classroom).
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
import { namedAction } from '~/utils/namedAction.server';
import { recordView } from '~/utils/viewAudit.server';
import { assertClassroomMutationAllowed, requireClassroomAdmin } from '~/utils/routeAuth.server';
import type { Route } from './+types/route';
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
  const setup = lti.ltiSetupRefusal(userId, classroom);
  // While LTI is for platform admins only: answered as if the screen did not exist,
  // recorded nowhere.
  if (setup === 'not_available') throw notFound();
  const viewingAs = Boolean(gate.impersonatedBy);
  if (setup === 'classroom_not_open') {
    if (request.method !== 'HEAD') {
      await recordRefusal(
        request,
        {
          userId,
          classroom,
          role: membership?.role,
          impersonatedBy: gate.impersonatedBy ?? null,
        },
        { tool: 'web:settings.lti.view', reason: 'feature_off' }
      );
    }
    return { open: false as const, viewingAs, connections: null };
  }
  const connections = await lti.connectionsForOwner({ userId, classroomId: classroom.id });
  // A platform admin viewing as the owner reads another person's setup: recorded.
  if (viewingAs) {
    await recordView(request, gate, {
      resourceType: 'LTI_CONNECTION',
      tool: 'web:settings.lti.view',
      data: {
        installs: connections.installs.length,
        course_links: connections.courseLinks.length,
      },
    });
  }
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
  const setup = lti.ltiSetupRefusal(userId, classroom);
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
  await recordMutationRefusal(request, caller, REFUSAL_TOOL);
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
  if (setup === 'classroom_not_open') {
    await recordRefusal(request, caller, { tool: REFUSAL_TOOL, reason: 'feature_off' });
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
          { platformId, clientId, deploymentId, userId, ip: requestIp(request) },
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
        const { changed, started } = await ltiGradebook.setCourseLinkGradebookSync({
          linkId,
          classroomId: classroom.id,
          on: body.gradebook_sync,
          actor: await auditActor(request, gate, 'web:settings.lti.gradebook_sync'),
        });
        return {
          success: !body.gradebook_sync
            ? 'Gradebook sync off'
            : !changed
              ? 'Gradebook sync on'
              : started
                ? 'Gradebook sync on: syncing now'
                : 'Gradebook sync on: the first sync runs within a day',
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
  awaiting_first_launch: { label: 'Waiting for its first launch', hue: 'amber' },
  awaiting_approval: { label: 'Waiting for approval', hue: 'indigo' },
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

function CopyField({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="mb-1 text-sm font-medium text-ink-1">{label}</div>
      <div className="flex items-center gap-2">
        <input
          type="text"
          readOnly
          value={value}
          aria-label={label}
          onFocus={event => event.currentTarget.select()}
          className="min-w-0 flex-1 truncate rounded-lg bg-paper px-3 py-1.5 font-mono text-sm text-ink-1 ring-1 ring-line"
        />
        <Button
          onClick={() => {
            navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      {hint && <div className="mt-1 text-xs text-ink-3">{hint}</div>}
    </div>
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

const SettingsLti = ({ loaderData }: Route.ComponentProps) => {
  const { open, viewingAs, connections } = loaderData;
  const { class: classSlug } = useParams();
  const { fetcher } = useGlobalFetcher();
  const { modal } = App.useApp();
  const { terms } = useGitWeb();
  const [platformId, setPlatformId] = useState<string | undefined>(undefined);
  const [clientId, setClientId] = useState('');
  const [deploymentId, setDeploymentId] = useState('');

  const where = `${terms.platform} ${terms.org}`;

  if (!open || !connections) {
    return (
      <div>
        <h2 className="text-base font-semibold text-ink-0">LTI</h2>
        <p className="mt-3 rounded-xl bg-amber-bg px-4 py-3 text-sm text-amber-ink ring-1 ring-amber-bord">
          {NOT_OPEN}
        </p>
      </div>
    );
  }

  const { platforms, installs, courseLinks, otherClassroomsInOrganization, toolUrls } = connections;
  const writable = !viewingAs;

  const submit = (intent: string, payload: Record<string, unknown>) =>
    fetcher!.submit(payload as never, {
      method: 'POST',
      encType: 'application/json',
      action: `/admin/${classSlug}/settings/lti?/${intent}`,
    });

  const register = () =>
    submit('register', {
      platform_id: platformId ?? '',
      client_id: clientId.trim(),
      deployment_id: deploymentId.trim(),
    });

  const confirmWithdraw = (install: (typeof installs)[number]) =>
    modal.confirm({
      title: 'Withdraw this install?',
      content: `${install.platform.name} client ID ${install.client_id} is no longer registered for you. Register it again to use it.`,
      okText: 'Withdraw',
      okButtonProps: { danger: true },
      onOk: () => submit('withdraw', { install_id: install.id }),
    });

  const confirmUnbind = (link: (typeof courseLinks)[number]) =>
    modal.confirm({
      title: 'Unlink this course?',
      content: `${link.platform.name} course ${link.course_key} stops opening this class. Students keep their membership and their work. Linking it again takes a new launch from the course and a new approval.`,
      okText: 'Unlink',
      okButtonProps: { danger: true },
      onOk: () => submit('unbind', { course_link_id: link.id }),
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
          </div>
        ) : (
          <p className="text-sm text-ink-3">This server has no address set for its tool URLs.</p>
        )}
      </SettingSection>

      <SettingSection
        title="Register an install"
        description="The client ID and deployment ID your LMS gave Classmoji. Classmoji approves an install after its first launch."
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
            <div>
              <Button
                variant="primary"
                onClick={register}
                disabled={!writable || !platformId || !clientId.trim() || !deploymentId.trim()}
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
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-ink-3">
                <tr className="border-b border-line">
                  <th className="py-2 pr-4 font-medium">Platform</th>
                  <th className="py-2 pr-4 font-medium">Client ID</th>
                  <th className="py-2 pr-4 font-medium">Deployment ID</th>
                  <th className="py-2 pr-4 font-medium">State</th>
                  <th className="py-2 font-medium" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {installs.map(install => (
                  <tr key={install.id} className="border-b border-line last:border-0">
                    <td className="py-2 pr-4 text-ink-1">{install.platform.name}</td>
                    <td className="py-2 pr-4 font-mono text-ink-2">{install.client_id}</td>
                    <td className="py-2 pr-4 font-mono text-ink-2">{install.deployment_id}</td>
                    <td className="py-2 pr-4">
                      <StatePill state={install.state} />
                    </td>
                    <td className="py-2 text-right">
                      {install.state === 'awaiting_first_launch' && (
                        <Button
                          variant="danger"
                          disabled={!writable}
                          onClick={() => confirmWithdraw(install)}
                        >
                          Withdraw
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-ink-3">
                <tr className="border-b border-line">
                  <th className="py-2 pr-4 font-medium">Platform</th>
                  <th className="py-2 pr-4 font-medium">Course</th>
                  <th className="py-2 pr-4 font-medium">Learner accounts</th>
                  <th className="py-2 pr-4 font-medium">State</th>
                  <th className="py-2 pr-4 font-medium">Embedded reader</th>
                  <th className="py-2 pr-4 font-medium">Gradebook sync</th>
                  <th className="py-2 font-medium" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {courseLinks.map(link => (
                  <tr key={link.id} className="border-b border-line last:border-0">
                    <td className="py-2 pr-4 text-ink-1">{link.platform.name}</td>
                    <td className="py-2 pr-4 font-mono text-ink-2">{link.course_key}</td>
                    <td className="py-2 pr-4 text-ink-2">
                      {LEARNER_ACCOUNTS[link.learner_accounts] ?? link.learner_accounts}
                    </td>
                    <td className="py-2 pr-4">
                      <StatePill state={link.state} />
                    </td>
                    <td className="py-2 pr-4">
                      <Switch
                        size="small"
                        checked={link.embedded}
                        disabled={!writable}
                        aria-label="Embedded reader"
                        onChange={checked =>
                          submit('setEmbedded', { course_link_id: link.id, embedded: checked })
                        }
                      />
                    </td>
                    <td className="py-2 pr-4">
                      {link.platform.kind === 'canvas' ? (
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
                      ) : (
                        <span className="text-ink-4">Canvas only</span>
                      )}
                    </td>
                    <td className="py-2 text-right">
                      <div className="flex justify-end gap-2">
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
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-xs text-ink-3">
          With the embedded reader on, each LMS item opens its page or quiz without
          Classmoji&rsquo;s navigation. With gradebook sync on, Classmoji reads the Canvas
          course&rsquo;s roster and adds a gradebook column for each repository and quiz assignment
          students can see, unless the assignment is already an item in the course. See Gradebook
          &rarr; LMS.
        </p>
        {courseLinks.some(link => link.platform.kind === 'coursera') && (
          <p className="mt-2 text-xs text-ink-3">
            The Coursera plugin shows a page or slide deck inside a Coursera item. Upload it once in
            the course&rsquo;s Plugin Manager; each item can then be a plugin item or an LTI item.
            Only LTI items send grades to Coursera.
          </p>
        )}
      </SettingSection>
    </div>
  );
};

export default SettingsLti;
