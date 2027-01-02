import { useParams } from 'react-router';
import { App, Form, Switch } from 'antd';
import { Button } from '@classmoji/ui-components';
import { IconExternalLink } from '@tabler/icons-react';

import { namedAction } from '~/utils/namedAction.server';

import { ClassmojiService, ClassroomSettingsEntitlementError } from '@classmoji/services';
import { codeExercisesConfigured } from '@classmoji/services/code-exercises';
import getPrisma from '@classmoji/database';
import { getContentRepoName } from '@classmoji/utils';
import { SettingSection, TextLink } from '~/components';
import { ActionTypes } from '~/constants';
import { useGlobalFetcher } from '~/hooks';
import { useGitWeb } from '~/hooks/useGitWeb';
import {
  addClassroomAuditLog,
  assertClassroomAccess,
  assertClassroomMutationAllowed,
} from '~/utils/helpers';
import { collabServerEnv, notifyCollabFlag } from '~/utils/collab.server';
import { pickSettings } from '~/utils/pickSettings';
import { classroomForClient } from '~/utils/classroomForClient';
import { setCodeExercises } from './codeExercises.server';
import { setLiveEditing } from './liveEditing.server';
import { auditActor } from '~/utils/auditActor.server';
import type { Route } from './+types/route';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  // Authorize: only OWNER can access content settings
  const { classroom } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER'],
    resourceType: 'CONTENT_SETTINGS',
    attemptedAction: 'view',
  });

  // Return classroom with settings for display (API keys stripped by assertClassroomAccess;
  // the git organization's credentials by classroomForClient)
  return {
    organization: classroomForClient(classroom),
    // Whether this deployment has a live editing server at all; without one
    // the switch can only be turned off.
    liveEditingAvailable: collabServerEnv() !== null,
    // Without a runner on this deployment the code exercise switch is not shown.
    codeExercisesAvailable: codeExercisesConfigured(),
  };
};

const SettingsContent = ({ loaderData }: Route.ComponentProps) => {
  const { organization, liveEditingAvailable, codeExercisesAvailable } = loaderData;
  const { class: classSlug } = useParams();
  const { modal } = App.useApp();

  const { fetcher } = useGlobalFetcher();
  const web = useGitWeb();

  // content_repo is the stored, user-editable repo name; the org-level helper is
  // only a fallback for legacy classrooms that predate it.
  const gitOrgLogin = organization.git_organization?.login || classSlug || '';
  const repoName = organization.content_repo || getContentRepoName({ login: gitOrgLogin });
  const repoUrl = web.contentRepo(repoName);

  // Handler for customizable repo name (currently disabled in UI)
  const _handleContentRepoChange = (
    e: React.FocusEvent<HTMLInputElement> | React.KeyboardEvent<HTMLInputElement>
  ) => {
    const value = (e.target as HTMLInputElement).value;

    fetcher!.submit(
      {
        _action: 'saveContentRepo',
        content_repo_name: value,
      },
      {
        method: 'POST',
        encType: 'application/json',
        action: `/admin/${classSlug}/settings/content`,
      }
    );
  };

  const handleSlidesToggle = (checked: boolean) => {
    fetcher!.submit(
      {
        _action: 'saveContentSettings',
        slides_enabled: checked,
      },
      {
        method: 'POST',
        encType: 'application/json',
        action: `/admin/${classSlug}/settings/content`,
      }
    );
  };

  const liveEditingOn = organization.collab_enabled === true;
  const handleLiveEditingToggle = (checked: boolean) => {
    fetcher!.submit(
      { _action: 'saveLiveEditing', enabled: checked },
      {
        method: 'POST',
        encType: 'application/json',
        action: `/admin/${classSlug}/settings/content`,
      }
    );
  };

  const handleCodeExercisesToggle = (checked: boolean) => {
    fetcher!.submit(
      { _action: 'saveCodeExercises', enabled: checked },
      {
        method: 'POST',
        encType: 'application/json',
        action: `/admin/${classSlug}/settings/content`,
      }
    );
  };

  // The cache bust. Confirmed rather than immediate because it is a global act
  // — every asset URL in the classroom changes at once — even though it is a
  // safe one, and the confirm is where "safe" gets said out loud.
  const handleResetContentCache = () => {
    modal.confirm({
      title: 'Reset content cache',
      content:
        'Every image and file gets a new URL and is fetched fresh. Nothing is deleted, and links you have already shared keep working.',
      okText: 'Reset cache',
      onOk: () => {
        fetcher!.submit(
          { _action: 'resetContentCache' },
          {
            method: 'POST',
            encType: 'application/json',
            action: `/admin/${classSlug}/settings/content`,
          }
        );
      },
    });
  };

  // Toggle which course sections appear in the student/assistant sidebar.
  const handleNavToggle = (key: 'show_modules' | 'show_pages') => (checked: boolean) => {
    fetcher!.submit(
      { _action: 'saveContentSettings', [key]: checked },
      {
        method: 'POST',
        encType: 'application/json',
        action: `/admin/${classSlug}/settings/content`,
      }
    );
  };

  const settings = organization.settings || {};

  return (
    <div className="space-y-8">
      {/* Student Navigation visibility */}
      <SettingSection
        title="Student Navigation"
        description="Choose which course sections students and assistants see in the sidebar. Turn these on in any combination."
      >
        <Form layout="vertical" className="w-3/4">
          <Form.Item label="Show Modules">
            <Switch
              checked={settings.show_modules ?? true}
              onChange={handleNavToggle('show_modules')}
            />
          </Form.Item>
          <Form.Item label="Show Pages">
            <Switch
              checked={settings.show_pages ?? true}
              onChange={handleNavToggle('show_pages')}
            />
          </Form.Item>
        </Form>
      </SettingSection>

      {/* Content Repository Link */}
      <SettingSection
        title="Content Repository"
        description={
          web.isGitLab
            ? 'Your course content (slides, pages, syllabus) is stored in a Gitlab repository.'
            : 'Your course content (slides, pages, syllabus) is stored in a Github repository.'
        }
      >
        <TextLink
          href={repoUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2"
          important
        >
          <span className="font-mono text-sm">{repoName}</span>
          <IconExternalLink size={16} />
        </TextLink>
      </SettingSection>

      {/* Content cache bust */}
      <SettingSection
        title="Content Cache"
        description="Gives every image and file in this classroom a fresh URL. Use it if something looks stuck."
      >
        <div className="flex items-center gap-3">
          <Button onClick={handleResetContentCache}>Reset content cache</Button>
          <span className="text-xs text-ink-3">
            Version {organization.content_key_version ?? 0}
          </span>
        </div>
      </SettingSection>

      {/* Content Repository Name Setting - TEMPORARILY DISABLED
       * There are ~15 places in the codebase that hardcode the repo name pattern
       * instead of using getContentRepoName(). Until those are all updated,
       * allowing custom repo names would cause inconsistent behavior.
       * TODO: Update all hardcoded patterns to use the shared utility, then re-enable.
       */}
      {/* <SettingSection
        title="Content Repository"
        description="Configure the GitHub repository where your course content is stored. This repository is used by Slides and Ask Moji to access course materials."
      >
        <Form layout="vertical" className="w-3/4">
          <Form.Item label="Repository Name">
            <Input
              defaultValue={settings.content_repo_name || suggestedRepoName}
              onBlur={handleContentRepoChange}
              onPressEnter={handleContentRepoChange}
            />
          </Form.Item>
        </Form>
      </SettingSection> */}

      {/* Live editing (Classroom.collab_enabled) */}
      <SettingSection
        title="Live editing"
        description="Edit pages and slides together with your teaching team and see each other's changes as they happen."
      >
        <Form layout="vertical" className="w-3/4">
          <Form.Item
            label="Enable live editing"
            extra={
              !liveEditingAvailable && !liveEditingOn ? 'Not available on this server.' : undefined
            }
          >
            <Switch
              checked={liveEditingOn}
              disabled={!liveEditingAvailable && !liveEditingOn}
              onChange={handleLiveEditingToggle}
            />
          </Form.Item>
        </Form>
      </SettingSection>

      {/* Code exercises (Classroom.code_exercises_enabled) */}
      {codeExercisesAvailable && (
        <SettingSection
          title="Code exercises"
          description="Add code to pages and slides that students can edit and run. When this is off, exercises show their code only."
        >
          <Form layout="vertical" className="w-3/4">
            <Form.Item label="Enable code exercises" htmlFor="code-exercises-switch">
              <Switch
                id="code-exercises-switch"
                checked={organization.code_exercises_enabled === true}
                onChange={handleCodeExercisesToggle}
              />
            </Form.Item>
          </Form>
        </SettingSection>
      )}

      {/* Slides Section */}
      <SettingSection
        title="Slides"
        description="Enable slide presentations for this classroom. When enabled, instructors can create and present slides to students."
      >
        <Form layout="vertical" className="w-3/4">
          <Form.Item label="Enable Slides">
            <Switch checked={settings.slides_enabled ?? true} onChange={handleSlidesToggle} />
          </Form.Item>
        </Form>
      </SettingSection>
    </div>
  );
};

/** The only settings `saveContentSettings` is sent (the switches above); see pickSettings. */
const CONTENT_SETTINGS_FIELDS = ['slides_enabled', 'show_modules', 'show_pages'] as const;

export const action = async ({ params, request }: Route.ActionArgs) => {
  const classSlug = params.class!;

  // Authorize: only OWNER can modify content settings
  const gate = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER'],
    resourceType: 'CONTENT_SETTINGS',
    attemptedAction: 'modify',
  });
  const { userId, classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.settings.content'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();

  const formData = new FormData();
  if (data._action) {
    formData.append('_action', data._action);
  }

  return namedAction(formData, {
    async saveContentRepo() {
      const { content_repo_name } = data;
      await ClassmojiService.classroom.updateSettings(
        classroom.id,
        { content_repo_name: content_repo_name || null },
        await auditActor(request, gate, 'web:settings.content.repo')
      );
      return {
        success: 'Content repository updated',
        action: ActionTypes.SAVE_CONTENT_SETTINGS,
      };
    },

    // Gated by the same assertClassroomAccess + assertClassroomMutationAllowed
    // pair above as every other action on this route — an OWNER of a classroom
    // that is still open to writes. Nothing extra is needed: the bump is
    // idempotent in effect (the version is only ever compared to itself), it
    // destroys nothing, and it is scoped to the one classroom already
    // authorized.
    async resetContentCache() {
      const { content_key_version } = await ClassmojiService.contentDelivery.bumpContentKeyVersion(
        classroom.id,
        await auditActor(request, gate, 'web:settings.content.reset_cache')
      );
      return {
        success: 'Content cache reset',
        content_key_version,
        action: ActionTypes.RESET_CONTENT_CACHE,
      };
    },

    // Live collaborative editing for pages and slides. Same OWNER +
    // open-classroom gate as the rest of this action; the write, the collab
    // server call and the audit row are in liveEditing.server.ts.
    async saveLiveEditing() {
      return setLiveEditing(
        { classroom, userId, role: membership?.role, enabled: data.enabled },
        {
          collabAvailable: () => collabServerEnv() !== null,
          writeFlag: (classroomId, enabled) =>
            getPrisma().classroom.update({
              where: { id: classroomId },
              data: { collab_enabled: enabled },
              select: { id: true },
            }),
          notifyCollab: (classroomId, enabled) => notifyCollabFlag(classroomId, enabled),
          audit: entry => addClassroomAuditLog({ request, ...entry }),
        }
      );
    },

    // Whether pages and decks run code exercises. Same gate as the rest of
    // this action; the write and the audit row are in codeExercises.server.ts.
    async saveCodeExercises() {
      return setCodeExercises(
        { classroom, userId, role: membership?.role, enabled: data.enabled },
        {
          configured: () => codeExercisesConfigured(),
          writeFlag: (classroomId, enabled) =>
            getPrisma().classroom.update({
              where: { id: classroomId },
              data: { code_exercises_enabled: enabled },
              select: { id: true },
            }),
          audit: entry => addClassroomAuditLog({ request, ...entry }),
        }
      );
    },

    async saveContentSettings() {
      const updateData = pickSettings(data, CONTENT_SETTINGS_FIELDS);
      // updateSettings is the hard gate; catching here only turns the refusal
      // into a readable message instead of a 500.
      try {
        await ClassmojiService.classroom.updateSettings(
          classroom.id,
          updateData,
          await auditActor(request, gate, 'web:settings.content.features')
        );
      } catch (error: unknown) {
        if (error instanceof ClassroomSettingsEntitlementError) {
          await recordRefusal(
            request,
            { userId, classroom, role: membership?.role },
            { tool: 'web:settings.content.features', reason: 'plan' }
          );
          return {
            error: error.message,
            action: ActionTypes.SAVE_CONTENT_SETTINGS,
          };
        }
        throw error;
      }
      return {
        success: 'Content settings updated',
        action: ActionTypes.SAVE_CONTENT_SETTINGS,
      };
    },
  });
};

export default SettingsContent;
