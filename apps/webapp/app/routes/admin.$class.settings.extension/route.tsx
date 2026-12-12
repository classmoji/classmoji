import { Form, Input } from 'antd';
import { useState } from 'react';

import { namedAction } from '~/utils/namedAction.server';

import { ClassmojiService } from '@classmoji/services';
import { Button } from '@classmoji/ui-components';
import { SettingSection } from '~/components';
import { ActionTypes } from '~/constants';
import { useGlobalFetcher } from '~/hooks';
import { assertClassroomAccess, assertClassroomMutationAllowed } from '~/utils/helpers';
import { classroomForClient } from '~/utils/classroomForClient';
import { pickSettings } from '~/utils/pickSettings';
import { auditActor } from '~/utils/auditActor.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  // Authorize: only OWNER can access extension settings
  const { classroom } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER'],
    resourceType: 'SETTINGS',
    attemptedAction: 'view_extension_settings',
  });

  // Return classroom with settings for display (API keys stripped by assertClassroomAccess;
  // the git organization's credentials by classroomForClient)
  return { classroom: classroomForClient(classroom) };
};

const SettingsExtensions = ({ loaderData }: Route.ComponentProps) => {
  const { classroom } = loaderData;

  const settings = (classroom.settings ?? {}) as Record<string, unknown>;
  const [tokensPerHour, setTokensPerHour] = useState<string>(
    String(settings.default_tokens_per_hour ?? '')
  );

  const { fetcher } = useGlobalFetcher();

  const saveExtensionSettings = () => {
    fetcher!.submit(
      {
        // An empty field is 0 (no extensions); never a malformed or negative number.
        default_tokens_per_hour: Math.max(0, Number.parseInt(tokensPerHour, 10) || 0),
      },
      {
        action: '?/saveExtensionSettings',
        method: 'POST',
        encType: 'application/json',
      }
    );
  };

  return (
    <div className="w-2/3">
      <SettingSection
        title="Tokens per hour"
        description="What one extension hour costs a student, on every assignment that doesn't set its own price. Changing it reprices those assignments right away. 0 turns extensions off for them."
      >
        <Form layout="vertical">
          <Form.Item label="Tokens per hour">
            <Input
              type="number"
              min={0}
              step={1}
              value={tokensPerHour}
              onChange={e => setTokensPerHour(e.target.value)}
            />
          </Form.Item>
        </Form>
      </SettingSection>

      <div className="flex justify-end">
        <Button variant="primary" onClick={saveExtensionSettings}>
          Save
        </Button>
      </div>
    </div>
  );
};

/** The only settings this tab's form sends; see pickSettings. */
const EXTENSION_SETTINGS_FIELDS = ['default_tokens_per_hour'] as const;

export const action = async ({ params, request }: Route.ActionArgs) => {
  const classSlug = params.class!;

  // Authorize: only OWNER can modify extension settings
  const gate = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER'],
    resourceType: 'SETTINGS',
    attemptedAction: 'modify_extension_settings',
  });
  const { classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId: gate.userId, classroom, role: membership?.role },
    'web:admin.settings.extension'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();

  return namedAction(request, {
    async saveExtensionSettings() {
      await ClassmojiService.classroom.updateSettings(
        classroom.id,
        pickSettings(data, EXTENSION_SETTINGS_FIELDS),
        await auditActor(request, gate, 'web:settings.extension')
      );
      return {
        success: 'Extension settings updated',
        action: ActionTypes.SAVE_EXTENSION_SETTINGS,
      };
    },
  });
};

export default SettingsExtensions;
