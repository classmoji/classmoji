import { Form, Switch } from 'antd';
import { namedAction } from '~/utils/namedAction.server';

import { ClassmojiService, ClassroomSettingsValidationError } from '@classmoji/services';
import { listTimeZones, studentsWithoutGit } from '@classmoji/utils';
import { SettingSection } from '~/components';
import { ActionTypes } from '~/constants';
import { useGlobalFetcher } from '~/hooks';
import ProfileSection from './ProfileSection';
import StatusSection from './StatusSection';
import DefaultPageSection from './DefaultPageSection';
import TimeZoneSection from './TimeZoneSection';
import LearnerNamesSection from './LearnerNamesSection';
import { learnerNameMode } from '@classmoji/services/learner-name';
import { ltiOpenTo } from '@classmoji/services/lti';
import StudentGitSection from './StudentGitSection';
import { assertClassroomAccess, assertClassroomMutationAllowed } from '~/utils/helpers';
import { pickSettings } from '~/utils/pickSettings';
import { classroomForClient } from '~/utils/classroomForClient';
import { auditActor } from '~/utils/auditActor.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  // Authorize: only OWNER can access general settings
  const { classroom, userId } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER'],
    resourceType: 'SETTINGS',
    attemptedAction: 'view_general_settings',
  });

  // The class's published pages: the start pages students can land on.
  const publishedPages = await ClassmojiService.page.findPublishedForClassroom(classroom.id);

  // The zone picker's options come from the SERVER's Intl, the same data the
  // save validates against (see timeZoneOptions.ts). The stored zone is read
  // directly rather than off the sanitized settings, so it is always current.
  const [timeZone, learnerNames, studentGitBlock] = await Promise.all([
    ClassmojiService.classroom.getTimeZone(classroom.id),
    // The mode learners see each other in now: the owner's choice, else the
    // default (first name and initial with a Coursera course link).
    learnerNameMode(classroom.id),
    // A class with LMS learners keeps its students free of git accounts.
    studentsWithoutGit(classroom) ? ClassmojiService.classroom.studentGitBlock(classroom.id) : null,
  ]);

  // Return classroom for settings display (API keys stripped by assertClassroomAccess;
  // the git organization's credentials by classroomForClient)
  return {
    classroom: classroomForClient(classroom),
    publishedPages,
    timeZone,
    timeZones: listTimeZones(),
    learnerNames,
    studentGitBlock,
    ltiOpen: ltiOpenTo(userId),
  };
};

const SettingsGeneral = ({ loaderData }: Route.ComponentProps) => {
  const { classroom, publishedPages, timeZone, timeZones, learnerNames, studentGitBlock, ltiOpen } =
    loaderData;
  const { fetcher } = useGlobalFetcher();

  const handleRecentViewersToggle = (checked: boolean) => {
    fetcher!.submit(
      { recent_viewers_enabled: checked },
      { action: '?/saveRecentViewers', method: 'POST', encType: 'application/json' }
    );
  };

  const handleRecentlyViewedToggle = (checked: boolean) => {
    fetcher!.submit(
      { recently_viewed_enabled: checked },
      { action: '?/saveRecentlyViewed', method: 'POST', encType: 'application/json' }
    );
  };

  return (
    <div className="w-2/3 space-y-6">
      <ProfileSection
        organization={{
          name: classroom.name,
        }}
      />
      <StatusSection
        classroomId={classroom.id}
        status={classroom.status as 'ACTIVE' | 'LOCKED' | 'UNPUBLISHED'}
        isArchived={classroom.is_archived}
      />
      <DefaultPageSection
        currentDefault={classroom.settings?.default_student_page || 'dashboard'}
        publishedPages={publishedPages}
      />
      <TimeZoneSection current={timeZone} zones={timeZones} />
      <LearnerNamesSection current={learnerNames} />
      {studentsWithoutGit(classroom) && (
        <StudentGitSection
          platform={classroom.git_organization?.provider === 'GITLAB' ? 'Gitlab' : 'Github'}
          block={studentGitBlock}
          ltiOpen={ltiOpen}
        />
      )}
      <SettingSection
        title="Features"
        description="Enable or disable optional features for this classroom."
      >
        <Form layout="vertical">
          <Form.Item
            label="Recent Viewers"
            extra="Show who has recently viewed each page in the navbar"
          >
            <span>
              <Switch
                checked={classroom.settings?.recent_viewers_enabled ?? true}
                onChange={handleRecentViewersToggle}
              />
            </span>
          </Form.Item>
          <Form.Item
            label="Recently Viewed"
            extra="Show each member their own 'Recently Viewed' list on the dashboard"
          >
            <span>
              <Switch
                checked={classroom.settings?.recently_viewed_enabled ?? true}
                onChange={handleRecentlyViewedToggle}
              />
            </span>
          </Form.Item>
        </Form>
      </SettingSection>
    </div>
  );
};

/**
 * The only Classroom columns `saveProfile` may write.
 *
 * The request body reaches `classroom.update` as a whole object, so without
 * this every column on the model is settable by anyone who can POST here —
 * including `slug`, which is the sole key in every app URL and two HMAC
 * credentials and is set once at creation (schema comment on `Classroom.slug`),
 * and `git_org_id`, which would move the classroom to another organization.
 */
const PROFILE_FIELDS = ['name'] as const;

const pickProfileFields = (data: Record<string, unknown>) =>
  Object.fromEntries(
    PROFILE_FIELDS.filter(field => data[field] !== undefined).map(field => [field, data[field]])
  );

/** The only settings the "Recent Viewers" switch sends; see pickSettings. */
const RECENT_VIEWERS_FIELDS = ['recent_viewers_enabled'] as const;

/** The only settings the "Recently Viewed" switch sends; see pickSettings. */
const RECENTLY_VIEWED_FIELDS = ['recently_viewed_enabled'] as const;

export const action = async ({ params, request }: Route.ActionArgs) => {
  const classSlug = params.class!;

  // Authorize: only OWNER can modify general settings
  const gate = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER'],
    resourceType: 'SETTINGS',
    attemptedAction: 'modify_general_settings',
  });
  const { classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId: gate.userId, classroom, role: membership?.role },
    'web:admin.settings.general'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();

  return namedAction(request, {
    async saveProfile() {
      const fields = pickProfileFields(data);
      if (Object.keys(fields).length === 0) {
        return { error: 'Nothing to update' };
      }
      // The service records the save (name changed: field name only).
      await ClassmojiService.classroom.updateClassroomSettings(
        classroom.id,
        { classroom: fields as { name?: string } },
        await auditActor(request, gate, 'web:settings.general.profile')
      );
      return {
        success: 'Classroom profile updated',
        action: ActionTypes.SAVE_PROFILE,
      };
    },

    async saveRecentViewers() {
      await ClassmojiService.classroom.updateSettings(
        classroom.id,
        pickSettings(data, RECENT_VIEWERS_FIELDS),
        await auditActor(request, gate, 'web:settings.general.recent_viewers')
      );
      return {
        success: 'Recent viewers updated',
        action: ActionTypes.SAVE_RECENT_VIEWERS,
      };
    },

    async saveRecentlyViewed() {
      await ClassmojiService.classroom.updateSettings(
        classroom.id,
        pickSettings(data, RECENTLY_VIEWED_FIELDS),
        await auditActor(request, gate, 'web:settings.general.recently_viewed')
      );
      return {
        success: 'Recently viewed updated',
        action: ActionTypes.SAVE_RECENTLY_VIEWED,
      };
    },

    async saveTimeZone() {
      // Only `timezone` is read from the body, and the service validates it
      // against Intl (canonical spelling stored; null or blank clears it).
      if (!data || typeof data !== 'object' || !('timezone' in data)) {
        return { error: 'Nothing to update' };
      }
      try {
        await ClassmojiService.classroom.updateSettings(
          classroom.id,
          { timezone: (data as { timezone: unknown }).timezone as string | null },
          await auditActor(request, gate, 'web:settings.general.time_zone')
        );
      } catch (error: unknown) {
        if (error instanceof ClassroomSettingsValidationError) {
          return { error: error.message };
        }
        throw error;
      }
      return {
        success: 'Time zone updated',
        action: ActionTypes.SAVE_TIME_ZONE,
      };
    },

    async saveLearnerNames() {
      // Only `learner_name_display` is read from the body, and the service
      // accepts 'full' or 'first_initial' only.
      if (!data || typeof data !== 'object' || !('learner_name_display' in data)) {
        return { error: 'Nothing to update' };
      }
      const value = (data as { learner_name_display: unknown }).learner_name_display;
      if (value !== 'full' && value !== 'first_initial') {
        return { error: 'Choose how learner names are shown.' };
      }
      await ClassmojiService.classroom.updateSettings(
        classroom.id,
        { learner_name_display: value },
        await auditActor(request, gate, 'web:settings.general.learner_names')
      );
      return {
        success: 'Learner names updated',
        action: ActionTypes.SAVE_LEARNER_NAMES,
      };
    },

    async requireStudentGit() {
      // One way, and only for a class whose students need no git account; the
      // service records it, and how many students go back to pending.
      const result = await ClassmojiService.classroom.requireGitForStudents(
        classroom.id,
        await auditActor(request, gate, 'web:settings.general.student_git')
      );
      if (result.refused === 'lms_linked') {
        return {
          error:
            'This class is linked to an LMS course, whose students may have no git account. Unlink the course first.',
        };
      }
      if (result.refused === 'launch_only_students') {
        return {
          error:
            'Some students have only an LMS account, so they can’t connect a git account. Remove them on the Students page first.',
        };
      }
      if (!result.changed) return { error: 'Students of this class already need a git account.' };
      return {
        success: 'Students now need a git account',
        action: ActionTypes.REQUIRE_STUDENT_GIT,
      };
    },

    async saveDefaultPage() {
      // The service accepts the dashboard or a page of THIS classroom (the
      // gate's), and refuses anything else before writing.
      try {
        await ClassmojiService.classroom.updateSettings(
          classroom.id,
          { default_student_page: data.default_student_page },
          await auditActor(request, gate, 'web:settings.general.default_page')
        );
      } catch (error: unknown) {
        if (error instanceof ClassroomSettingsValidationError) {
          return { error: error.message };
        }
        throw error;
      }
      return {
        success: 'Default page updated',
        action: ActionTypes.SAVE_DEFAULT_PAGE,
      };
    },
  });
};

export default SettingsGeneral;
