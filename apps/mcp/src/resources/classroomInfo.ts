/**
 * `classroom-info` — classmoji://{org}/{slug} (any member).
 *
 * Mirrors what assertClassroomAccess hands every web loader: the classroom
 * sanitized via ClassmojiService.classroom.getClassroomForUI (SAFE_SETTINGS_FIELDS
 * whitelist; raw API keys replaced with has_anthropic_key / has_openai_key
 * booleans). The registry already resolved + sanitized it in ClassroomContext.
 *
 * One deliberate tightening over the web: the webapp returns the FULL
 * git_organization row on the classroom object (including the encrypted
 * `access_token` column for non-GitHub providers — a known over-fetch). Here
 * the organization is narrowed to public identity fields.
 */

import { codeExercisesConfigured } from '@classmoji/services/code-exercises';
import { learnerNameMode } from '@classmoji/services/learner-name';
import type { ResourceDefinition } from '../mcp/registry.ts';
import { MEMBER, classroomCtx } from './shape.ts';
import { classroomUrl } from '../links.ts';

interface SanitizedClassroom {
  id: string;
  slug: string;
  name: string;
  status: string;
  is_archived: boolean;
  is_example?: boolean;
  created_at?: Date | string;
  updated_at?: Date | string;
  code_exercises_enabled?: boolean;
  settings?: Record<string, unknown> | null;
  git_organization?: {
    login?: string | null;
    provider?: string | null;
    base_url?: string | null;
  } | null;
}

export const classroomInfoResource: ResourceDefinition = {
  name: 'classroom-info',
  uriTemplate: 'classmoji://{org}/{slug}',
  title: 'Classroom info',
  description:
    'Classroom name, status, archive flag, and sanitized settings (feature flags, LLM model ' +
    'choices, has_anthropic_key/has_openai_key booleans — never raw keys), plus your role in it, ' +
    '`learner_names`, how learners see each other’s names (full or first_initial: the ' +
    'setting, else first_initial with a Coursera link), `code_exercises_enabled` (readers can ' +
    'run code exercises) with `code_exercises_available` (this server has a runner for them), ' +
    "and `url`, the classroom's home in the app.",
  scope: 'read',
  roles: MEMBER,
  handler: async (_vars, ctx) => {
    const resolved = classroomCtx(ctx);
    const classroom = resolved.classroom as unknown as SanitizedClassroom;
    const org = classroom.git_organization;

    return {
      id: classroom.id,
      classroom: `${org?.login ?? 'unknown'}/${classroom.slug}`,
      name: classroom.name,
      // The classroom's home in the app, in the caller's role's tree.
      url: classroomUrl(resolved.role, classroom.slug),
      status: classroom.status,
      is_archived: classroom.is_archived,
      is_example: classroom.is_example ?? false,
      // Sanitized by getClassroomForUI: SAFE_SETTINGS_FIELDS + has_*_key booleans.
      settings: classroom.settings ?? null,
      // The class's switch, and whether this deployment has a runner at all.
      code_exercises_enabled: classroom.code_exercises_enabled === true,
      code_exercises_available: codeExercisesConfigured(),
      organization: org
        ? {
            login: org.login ?? null,
            provider: org.provider ?? null,
            base_url: org.base_url ?? null,
          }
        : null,
      viewer_role: resolved.role,
      // The mode in force (the settings page shows the same): the stored
      // `settings.learner_name_display`, else the Coursera default.
      learner_names: await learnerNameMode(classroom.id),
      // The zone every `*_local` field in this request is rendered in, and
      // where it came from: 'classroom' (the course setting), 'caller' (the
      // requester's browser zone, sent by Ask Moji when the course has none),
      // or 'default' (UTC, because neither is set). `classroom_timezone` is the
      // course setting itself, null when unset.
      timezone: resolved.effectiveTimezone.timeZone,
      timezone_source: resolved.effectiveTimezone.source,
      classroom_timezone: resolved.timezone,
      timezone_is_default: resolved.effectiveTimezone.source === 'default',
    };
  },
};
