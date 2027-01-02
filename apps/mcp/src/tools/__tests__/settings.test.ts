/**
 * Unit tests for classroom_settings_update / classroom_status_update /
 * org_repo_settings_update.
 *
 * Security focus: `updateSettings` is a bare upsert that writes ANY key it
 * receives (including anthropic_api_key / openai_api_key), and the web actions
 * forward whole request bodies into it. These tools must build an EXPLICIT
 * object instead — so the load-bearing assertions here are that the object
 * handed to the service contains EXACTLY the expected keys, and that an extra
 * key riding along on the arguments is not forwarded. The same rule is checked
 * for classroom.update (name only) and the organization settings service call.
 *
 * The settings save goes to the service as ONE call (`updateClassroomSettings`:
 * settings and name together, with the serviceActor), which writes the audit
 * row; the stand-in below hands its two halves to `updateSettings` and
 * `classroomUpdate`, so the payload assertions read what each half was given.
 * The tools write no row of their own, except for the code exercises switch:
 * the rows are pinned in packages/services settingsAudit.integration.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ToolContext } from '../../mcp/registry.ts';

const mocks = vi.hoisted(() => ({
  classroomUpdate: vi.fn(),
  setLifecycle: vi.fn(),
  updateSettings: vi.fn(),
  updateClassroomSettings: vi.fn(),
  classroomFindById: vi.fn(),
  pageFindById: vi.fn(),
  updateOrgRepoSettings: vi.fn(),
  getGitHubTokenForUser: vi.fn(),
  clearRevokedTokenForUser: vi.fn(),
  getGitProvider: vi.fn(),
  auditCreate: vi.fn(),
  codeExercisesConfigured: vi.fn(),
}));

vi.mock('@classmoji/services/code-exercises', () => ({
  codeExercisesConfigured: () => mocks.codeExercisesConfigured(),
}));

// Stand-in with the service's contract (the real one is tested in services).
class OrgRepoSettingsError extends Error {
  code: string;
  status?: number;
  constructor(code: string, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// The real rule lives in classroom.service (tested there); this stand-in has the
// same contract so the tool's wiring — call it, store what it returns, map its
// refusal — is what gets tested here.
class ClassroomSettingsValidationError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

class ClassroomSettingsEntitlementError extends Error {}

vi.mock('@classmoji/services', () => ({
  ClassroomSettingsValidationError,
  ClassroomSettingsEntitlementError,
  ClassmojiService: {
    classroom: {
      normalizeTimeZoneSetting: (value: unknown) => {
        if (value === null) return null;
        if (value === 'america/new_york') return 'America/New_York';
        throw new ClassroomSettingsValidationError(
          'TIMEZONE_INVALID',
          `'${String(value)}' is not a time zone`
        );
      },
      // The service's rule: trimmed, blank = cleared, at most 4,000 characters.
      normalizeInstructionsSetting: (value: unknown) => {
        if (value === null) return null;
        if (typeof value !== 'string') {
          throw new ClassroomSettingsValidationError('INSTRUCTIONS_INVALID', 'must be text');
        }
        const text = value.trim();
        if (text === '') return null;
        if (text.length > 4000) {
          throw new ClassroomSettingsValidationError('INSTRUCTIONS_TOO_LONG', 'too long');
        }
        return text;
      },
      // The service's rule: a mode, or null for the default.
      normalizeLearnerNameDisplaySetting: (value: unknown) => {
        if (value === null) return null;
        if (value === 'full' || value === 'first_initial') return value;
        throw new ClassroomSettingsValidationError('LEARNER_NAME_DISPLAY_INVALID', 'not a mode');
      },
      update: (...a: unknown[]) => mocks.classroomUpdate(...a),
      updateSettings: (...a: unknown[]) => mocks.updateSettings(...a),
      updateClassroomSettings: (...a: unknown[]) => mocks.updateClassroomSettings(...a),
      findById: (...a: unknown[]) => mocks.classroomFindById(...a),
    },
    classroomLifecycle: {
      setLifecycle: (...a: unknown[]) => mocks.setLifecycle(...a),
      isActiveClassroomLimitError: (error: unknown) =>
        (error as { code?: unknown })?.code === 'PLAN_ACTIVE_CLASSROOM_LIMIT',
      NO_PLAN_OWNER: 'NO_PLAN_OWNER',
    },
    page: { findById: (...a: unknown[]) => mocks.pageFindById(...a) },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      record: (row: unknown) =>
        import('../../__tests__/support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
    },
    orgRepoSettings: {
      updateOrgRepoSettings: (...a: unknown[]) => mocks.updateOrgRepoSettings(...a),
    },
    githubUserToken: {
      getGitHubTokenForUser: (...a: unknown[]) => mocks.getGitHubTokenForUser(...a),
      clearRevokedTokenForUser: (...a: unknown[]) => mocks.clearRevokedTokenForUser(...a),
    },
  },
  OrgRepoSettingsError,
  getGitProvider: (...a: unknown[]) => mocks.getGitProvider(...a),
}));

const { classroomSettingsUpdateTool, classroomStatusUpdateTool, orgRepoSettingsUpdateTool } =
  await import('../settings.ts');
const { requireRole } = await import('../../authz/pure.ts');

const CTX: ToolContext = {
  viewer: { userId: 'owner-1', clientId: 'c', scopes: new Set(['read', 'write']) },
  classroom: {
    classroomId: 'class-1',
    role: 'OWNER',
    status: 'ACTIVE',
    membership: { id: 'm-1', role: 'OWNER' },
    classroom: { settings: {} },
  },
} as unknown as ToolContext;

function parse(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0].text);
}

/** The actor every settings tool hands its service (serviceActor). */
const actorFor = (tool: string) => ({
  userId: 'owner-1',
  role: 'OWNER',
  tool,
  impersonatedBy: null,
  clientId: 'c',
  via: 'mcp',
});
const WRITTEN = { written: 1, missed: 0 };

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.updateSettings.mockResolvedValue({});
  mocks.updateClassroomSettings.mockImplementation(
    async (
      classroomId: string,
      save: { settings?: Record<string, unknown>; classroom?: { name?: string } }
    ) => {
      if (save.settings) await mocks.updateSettings(classroomId, save.settings);
      if (save.classroom) await mocks.classroomUpdate(classroomId, save.classroom);
      return { settings: {}, classroom: null, audit: WRITTEN };
    }
  );
  mocks.classroomUpdate.mockResolvedValue({ status: 'ACTIVE', is_archived: false });
  mocks.setLifecycle.mockResolvedValue({ status: 'ACTIVE', is_archived: false });
  mocks.getGitHubTokenForUser.mockResolvedValue({ token: 'ghu_owner', expiresAt: null });
  mocks.updateOrgRepoSettings.mockImplementation(
    async ({ input }: { input: Record<string, unknown> }) => ({
      org: 'myorg',
      changes: Object.fromEntries(
        Object.entries(input).map(([field, to]) => [field, { from: null, to }])
      ),
      settings: input,
      value: Object.entries(input)
        .map(([field, to]) => `${field}=${String(to)}`)
        .join(';'),
      audit: WRITTEN,
    })
  );
});

describe('classroom_settings_update', () => {
  it('requires at least one field', async () => {
    await expect(
      classroomSettingsUpdateTool.handler({ classroom: 'org/w26' }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    expect(mocks.classroomUpdate).not.toHaveBeenCalled();
  });

  it('passes an explicit object with EXACTLY the validated keys', async () => {
    await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', quizzes_enabled: false, default_tokens_per_hour: 5 },
      CTX
    );

    const [classroomId, settings] = mocks.updateSettings.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(classroomId).toBe('class-1'); // from ctx, never from args
    expect(Object.keys(settings).sort()).toEqual(['default_tokens_per_hour', 'quizzes_enabled']);
    expect(settings).toEqual({ quizzes_enabled: false, default_tokens_per_hour: 5 });
  });

  it('never forwards an unknown argument key to the settings upsert', async () => {
    // updateSettings writes any key it receives — including API-key columns. An
    // extra key on the arguments must therefore die at the tool boundary, not
    // reach the service. (The registry's zod validation would already strip it;
    // this proves the handler does not depend on that.)
    await classroomSettingsUpdateTool.handler(
      {
        classroom: 'org/w26',
        show_pages: true,
        anthropic_api_key: 'sk-should-never-be-written',
        content_repo_name: 'nope',
      } as unknown as Parameters<typeof classroomSettingsUpdateTool.handler>[0],
      CTX
    );

    const settings = mocks.updateSettings.mock.calls[0][1] as Record<string, unknown>;
    expect(settings).toEqual({ show_pages: true });
    expect(settings).not.toHaveProperty('anthropic_api_key');
    expect(settings).not.toHaveProperty('content_repo_name');
    expect(JSON.stringify(mocks.updateSettings.mock.calls)).not.toContain('sk-should-never');
  });

  it('passes name as the classroom half of the save (PROFILE_FIELDS), never among the settings', async () => {
    await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', name: 'CS 52 — Winter', theme: 'sand' },
      CTX
    );

    expect(mocks.classroomUpdate).toHaveBeenCalledWith('class-1', { name: 'CS 52 — Winter' });
    const settings = mocks.updateSettings.mock.calls[0][1] as Record<string, unknown>;
    expect(settings).toEqual({ theme: 'sand' });
    expect(settings).not.toHaveProperty('name');
  });

  it('does not touch the classroom row when only settings change', async () => {
    await classroomSettingsUpdateTool.handler({ classroom: 'org/w26', show_repos: false }, CTX);
    expect(mocks.classroomUpdate).not.toHaveBeenCalled();
  });

  it('does not touch settings when only the name changes', async () => {
    await classroomSettingsUpdateTool.handler({ classroom: 'org/w26', name: 'Renamed' }, CTX);
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    expect(mocks.classroomUpdate).toHaveBeenCalledWith('class-1', { name: 'Renamed' });
  });

  it('resolves a page: default_student_page inside this classroom', async () => {
    mocks.pageFindById.mockResolvedValue({ id: 'page-1', classroom_id: 'class-1' });

    await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', default_student_page: 'page:page-1' },
      CTX
    );
    expect(mocks.updateSettings.mock.calls[0][1]).toEqual({ default_student_page: 'page:page-1' });
  });

  it('refuses a page from another classroom (S1) and writes nothing', async () => {
    mocks.pageFindById.mockResolvedValue({ id: 'page-1', classroom_id: 'OTHER-class' });

    await expect(
      classroomSettingsUpdateTool.handler(
        { classroom: 'org/w26', default_student_page: 'page:page-1' },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'not_found', message: 'Page not found in this classroom' });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('rejects a malformed default_student_page', async () => {
    await expect(
      classroomSettingsUpdateTool.handler(
        { classroom: 'org/w26', default_student_page: 'grades' },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it("answers the settings service's own start-page refusal as invalid_params", async () => {
    // The page passed the tool's check, then the service's shared rule (the
    // one the web Settings page reads) refused it: a page deleted in between.
    mocks.pageFindById.mockResolvedValue({ id: 'page-1', classroom_id: 'class-1' });
    mocks.updateClassroomSettings.mockRejectedValueOnce(
      new ClassroomSettingsValidationError(
        'START_PAGE_INVALID',
        "The start page must be the dashboard or one of this class's pages."
      )
    );
    await expect(
      classroomSettingsUpdateTool.handler(
        { classroom: 'org/w26', default_student_page: 'page:page-1' },
        CTX
      )
    ).rejects.toMatchObject({ kind: 'invalid_params' });
  });

  it('saves settings and name as one call with its actor, and writes no row itself', async () => {
    const result = await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', name: 'Renamed', slides_enabled: true },
      CTX
    );
    expect(mocks.updateClassroomSettings).toHaveBeenCalledExactlyOnceWith(
      'class-1',
      { settings: { slides_enabled: true }, classroom: { name: 'Renamed' } },
      actorFor('classroom_settings_update')
    );
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    // The answer names what was submitted, as before.
    expect(parse(result)).toEqual({
      success: true,
      updated_fields: ['slides_enabled', 'name'],
      settings: { slides_enabled: true, name: 'Renamed' },
    });
  });

  it('marks the call when the service could not write its row', async () => {
    mocks.updateClassroomSettings.mockResolvedValue({
      settings: {},
      classroom: null,
      audit: { written: 0, missed: 1 },
    });
    const ctx = { ...CTX } as ToolContext;
    await classroomSettingsUpdateTool.handler({ classroom: 'org/w26', show_pages: false }, ctx);
    expect(ctx.auditIncomplete).toBe(true);
  });

  it('constrains theme to the known keys in the schema', () => {
    const theme = classroomSettingsUpdateTool.inputSchema.theme;
    expect(theme.safeParse('stone').success).toBe(true);
    expect(theme.safeParse('lavender').success).toBe(true);
    expect(theme.safeParse('neon').success).toBe(false);
  });

  it('exposes no API-key or llm_* fields in its schema', () => {
    const keys = Object.keys(classroomSettingsUpdateTool.inputSchema);
    expect(keys.filter(k => k.includes('api_key') || k.startsWith('llm_'))).toEqual([]);
    // content_repo_name is a legacy column and stays out.
    expect(keys).not.toContain('content_repo_name');
  });

  it('exposes show_grades_to_students as a boolean in its schema', () => {
    const keys = Object.keys(classroomSettingsUpdateTool.inputSchema);
    expect(keys).toContain('show_grades_to_students');
    const schema = z.object(classroomSettingsUpdateTool.inputSchema);
    const base = { classroom: 'org/w26' };
    expect(schema.safeParse({ ...base, show_grades_to_students: true }).success).toBe(true);
    expect(schema.safeParse({ ...base, show_grades_to_students: false }).success).toBe(true);
    expect(schema.safeParse({ ...base, show_grades_to_students: 'true' }).success).toBe(false);
    expect(schema.safeParse({ ...base, show_grades_to_students: 1 }).success).toBe(false);
  });

  it('persists show_grades_to_students as a boolean, off included', async () => {
    const result = await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', show_grades_to_students: false },
      CTX
    );
    expect(mocks.updateSettings).toHaveBeenCalledWith('class-1', {
      show_grades_to_students: false,
    });
    expect(parse(result)).toMatchObject({
      updated_fields: ['show_grades_to_students'],
      settings: { show_grades_to_students: false },
    });

    await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', show_grades_to_students: true },
      CTX
    );
    expect(mocks.updateSettings).toHaveBeenLastCalledWith('class-1', {
      show_grades_to_students: true,
    });
  });

  it('persists final_grades_released, release and hide, with its actor', async () => {
    const schema = z.object(classroomSettingsUpdateTool.inputSchema);
    const base = { classroom: 'org/w26' };
    expect(schema.safeParse({ ...base, final_grades_released: true }).success).toBe(true);
    expect(schema.safeParse({ ...base, final_grades_released: 'true' }).success).toBe(false);

    for (const released of [true, false]) {
      const result = await classroomSettingsUpdateTool.handler(
        { classroom: 'org/w26', final_grades_released: released },
        CTX
      );
      expect(mocks.updateSettings).toHaveBeenLastCalledWith('class-1', {
        final_grades_released: released,
      });
      expect(parse(result)).toMatchObject({
        updated_fields: ['final_grades_released'],
        settings: { final_grades_released: released },
      });
      expect(mocks.updateClassroomSettings).toHaveBeenLastCalledWith(
        'class-1',
        { settings: { final_grades_released: released } },
        actorFor('classroom_settings_update')
      );
    }
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('hands every call to the service, so on then off are two saves', async () => {
    for (const enabled of [true, false]) {
      await classroomSettingsUpdateTool.handler(
        { classroom: 'org/w26', syllabus_bot_enabled: enabled },
        CTX
      );
    }
    expect(mocks.updateClassroomSettings).toHaveBeenCalledTimes(2);
  });

  it('is an owner-only, non-destructive write, as the web Settings page is', () => {
    // admin.$class.settings.grades gates its action on requireClassroomAdmin
    // (OWNER). The registry applies the tool's roles through requireRole before
    // the handler runs, so every field here, the estimate switch included, is
    // written by the OWNER only.
    expect(classroomSettingsUpdateTool.scope).toBe('write');
    expect(classroomSettingsUpdateTool.roles).toEqual(['OWNER']);
    expect(classroomSettingsUpdateTool.annotations).toEqual({
      destructive: false,
      openWorld: false,
    });
    for (const role of ['TEACHER', 'ASSISTANT', 'STUDENT'] as const) {
      let refusal: unknown;
      try {
        requireRole([{ role }], classroomSettingsUpdateTool.roles);
      } catch (error) {
        refusal = error;
      }
      expect(refusal, role).toMatchObject({ kind: 'forbidden', code: 'INSUFFICIENT_ROLE' });
    }
    expect(requireRole([{ role: 'OWNER' }], classroomSettingsUpdateTool.roles)).toEqual({
      role: 'OWNER',
    });
  });

  it('keeps its description under the 1,500-byte cut', () => {
    expect(Buffer.byteLength(classroomSettingsUpdateTool.description, 'utf8')).toBeLessThan(1500);
    expect(classroomSettingsUpdateTool.description).toContain('code exercises');
    expect(classroomSettingsUpdateTool.description).toContain('show_grades_to_students');
    expect(classroomSettingsUpdateTool.description).toContain('final_grades_released');
    // The estimate never shows the override; only the released final grade does.
    expect(classroomSettingsUpdateTool.description).not.toContain('(or their letter override)');
  });

  it('rejects negative numeric settings in the schema', () => {
    const schema = z.object(classroomSettingsUpdateTool.inputSchema);
    const base = { classroom: 'org/w26' };
    expect(schema.safeParse({ ...base, default_tokens_per_hour: -1 }).success).toBe(false);
    expect(schema.safeParse({ ...base, default_tokens_per_hour: 1.5 }).success).toBe(false);
    expect(schema.safeParse({ ...base, late_penalty_points_per_hour: -0.5 }).success).toBe(false);
    expect(schema.safeParse({ ...base, late_penalty_points_per_hour: 2.5 }).success).toBe(true);
    expect(schema.safeParse({ ...base, name: '   ' }).success).toBe(false);
  });
});

describe('classroom_settings_update — code exercises', () => {
  const ctxWith = (enabled: boolean) =>
    ({
      ...CTX,
      classroom: { ...CTX.classroom, classroom: { settings: {}, code_exercises_enabled: enabled } },
    }) as unknown as ToolContext;
  const set = (args: Record<string, unknown>, ctx: ToolContext) =>
    classroomSettingsUpdateTool.handler({ classroom: 'org/w26', ...args }, ctx);

  beforeEach(() => mocks.codeExercisesConfigured.mockReturnValue(true));

  it.each([true, false])('sets the switch to %s with the web action’s row', async enabled => {
    const result = await set({ code_exercises_enabled: enabled }, ctxWith(!enabled));
    expect(mocks.classroomUpdate).toHaveBeenCalledExactlyOnceWith('class-1', {
      code_exercises_enabled: enabled,
    });
    expect(mocks.updateClassroomSettings).not.toHaveBeenCalled();
    expect(mocks.auditCreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        classroom_id: 'class-1',
        resource_type: 'CONTENT_SETTINGS',
        resource_id: 'class-1',
        action: 'UPDATE',
        data: expect.objectContaining({
          tool: 'classroom_settings_update',
          field: 'code_exercises_enabled',
          from: !enabled,
          value: enabled,
        }),
      })
    );
    expect(parse(result)).toEqual({
      success: true,
      updated_fields: ['code_exercises_enabled'],
      settings: { code_exercises_enabled: enabled },
    });
  });

  it('writes nothing when it is so already', async () => {
    await set({ code_exercises_enabled: true }, ctxWith(true));
    expect(mocks.classroomUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('where code cannot run: on is refused before anything is saved, off is not', async () => {
    mocks.codeExercisesConfigured.mockReturnValue(false);
    await expect(
      set({ code_exercises_enabled: true, show_pages: false }, ctxWith(false))
    ).rejects.toMatchObject({
      kind: 'invalid_params',
      message: 'Code exercises are not available on this server.',
    });
    expect(mocks.updateClassroomSettings).not.toHaveBeenCalled();
    await set({ code_exercises_enabled: false }, ctxWith(true));
    expect(mocks.classroomUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('classroom_settings_update — timezone', () => {
  it('stores the canonical zone and echoes it', async () => {
    const result = await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', timezone: 'america/new_york' },
      CTX
    );
    expect(mocks.updateSettings).toHaveBeenCalledWith('class-1', { timezone: 'America/New_York' });
    expect(parse(result).settings).toEqual({ timezone: 'America/New_York' });
  });

  it('clears the zone with null', async () => {
    await classroomSettingsUpdateTool.handler({ classroom: 'org/w26', timezone: null }, CTX);
    expect(mocks.updateSettings).toHaveBeenCalledWith('class-1', { timezone: null });
  });

  it('refuses an unknown zone as invalid_params and writes nothing', async () => {
    const error = await classroomSettingsUpdateTool
      .handler({ classroom: 'org/w26', timezone: 'Mars/Olympus' }, CTX)
      .catch(e => e);
    expect(error.kind).toBe('invalid_params');
    expect(error.code).toBe('TIMEZONE_INVALID');
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it('accepts a nullable string in the schema', () => {
    const schema = z.object(classroomSettingsUpdateTool.inputSchema);
    expect(schema.safeParse({ classroom: 'o/s', timezone: null }).success).toBe(true);
    expect(schema.safeParse({ classroom: 'o/s', timezone: 5 }).success).toBe(false);
  });
});

describe('classroom_settings_update — learner names', () => {
  it('stores the mode through the explicit payload and echoes it', async () => {
    const result = await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', learner_name_display: 'first_initial' },
      CTX
    );
    expect(mocks.updateSettings).toHaveBeenCalledWith('class-1', {
      learner_name_display: 'first_initial',
    });
    expect(parse(result).settings).toEqual({ learner_name_display: 'first_initial' });
  });

  it('takes the two modes only, as the web Settings page does', () => {
    const schema = z.object(classroomSettingsUpdateTool.inputSchema);
    expect(schema.safeParse({ classroom: 'o/s', learner_name_display: 'full' }).success).toBe(true);
    for (const value of ['initials', null, 1]) {
      expect(schema.safeParse({ classroom: 'o/s', learner_name_display: value }).success).toBe(
        false
      );
    }
  });
});

describe('classroom_settings_update — Ask Moji instructions', () => {
  const SECRET = 'Never give full solutions; point to the lecture notes.';

  it('stores the trimmed instructions through the explicit payload', async () => {
    const result = await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', syllabus_bot_instructions: `  ${SECRET}  ` },
      CTX
    );
    expect(mocks.updateSettings).toHaveBeenCalledWith('class-1', {
      syllabus_bot_instructions: SECRET,
    });
    expect(parse(result).updated_fields).toEqual(['syllabus_bot_instructions']);
  });

  it('clears them with null or blank text', async () => {
    await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', syllabus_bot_instructions: null },
      CTX
    );
    await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', syllabus_bot_instructions: '   ' },
      CTX
    );
    expect(mocks.updateSettings.mock.calls).toEqual([
      ['class-1', { syllabus_bot_instructions: null }],
      ['class-1', { syllabus_bot_instructions: null }],
    ]);
  });

  it('refuses text over the limit as invalid_params with the service code, writing nothing', async () => {
    const error = await classroomSettingsUpdateTool
      .handler({ classroom: 'org/w26', syllabus_bot_instructions: 'x'.repeat(4001) }, CTX)
      .catch((e: unknown) => e as { kind: string; code: string });
    expect(error).toMatchObject({ kind: 'invalid_params', code: 'INSTRUCTIONS_TOO_LONG' });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('accepts 4,000 characters padded with whitespace, storing them trimmed', async () => {
    const text = 'x'.repeat(4000);
    const padded = `\n  ${text}  \n`;
    const schema = z.object(classroomSettingsUpdateTool.inputSchema);
    expect(schema.safeParse({ classroom: 'o/s', syllabus_bot_instructions: padded }).success).toBe(
      true
    );
    await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', syllabus_bot_instructions: padded },
      CTX
    );
    expect(mocks.updateSettings).toHaveBeenCalledWith('class-1', {
      syllabus_bot_instructions: text,
    });
  });

  it('refuses non-text as invalid_params with the service code', async () => {
    const error = await classroomSettingsUpdateTool
      .handler({ classroom: 'org/w26', syllabus_bot_instructions: 5 as unknown as string }, CTX)
      .catch((e: unknown) => e as { kind: string; code: string });
    expect(error).toMatchObject({ kind: 'invalid_params', code: 'INSTRUCTIONS_INVALID' });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it('bounds the raw schema at 8,000 characters, nullable; the 4,000 cap is after trimming', () => {
    const schema = z.object(classroomSettingsUpdateTool.inputSchema);
    const base = { classroom: 'o/s' };
    expect(schema.safeParse({ ...base, syllabus_bot_instructions: 'x'.repeat(4000) }).success).toBe(
      true
    );
    // Over 4,000 raw passes the schema; the handler refuses it once trimmed (above).
    expect(schema.safeParse({ ...base, syllabus_bot_instructions: 'x'.repeat(4001) }).success).toBe(
      true
    );
    expect(schema.safeParse({ ...base, syllabus_bot_instructions: 'x'.repeat(8001) }).success).toBe(
      false
    );
    expect(schema.safeParse({ ...base, syllabus_bot_instructions: null }).success).toBe(true);
    expect(schema.safeParse({ ...base, syllabus_bot_instructions: 5 }).success).toBe(false);
  });

  it('leaves the row to the service, whose actor carries no instructions text', async () => {
    await classroomSettingsUpdateTool.handler(
      { classroom: 'org/w26', syllabus_bot_instructions: SECRET, syllabus_bot_enabled: true },
      CTX
    );
    const [, , actor] = mocks.updateClassroomSettings.mock.calls[0];
    expect(actor).toEqual(actorFor('classroom_settings_update'));
    expect(JSON.stringify(actor)).not.toContain('lecture notes');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('is owner only, and still says model and effort are managed in the web app', () => {
    expect(classroomSettingsUpdateTool.roles).toEqual(['OWNER']);
    const description = classroomSettingsUpdateTool.description;
    expect(description).toContain('syllabus_bot_instructions');
    expect(description).toContain('managed in the web app');
    expect(Object.keys(classroomSettingsUpdateTool.inputSchema)).not.toContain(
      'syllabus_bot_model'
    );
    expect(Object.keys(classroomSettingsUpdateTool.inputSchema)).not.toContain(
      'syllabus_bot_effort'
    );
  });
});

describe('every settings tool description', () => {
  it('stays under 1,500 bytes', () => {
    for (const tool of [
      classroomSettingsUpdateTool,
      classroomStatusUpdateTool,
      orgRepoSettingsUpdateTool,
    ]) {
      expect(Buffer.byteLength(tool.description, 'utf8'), tool.name).toBeLessThan(1500);
    }
  });
});

describe('classroom_status_update', () => {
  it('requires status and/or is_archived', async () => {
    await expect(
      classroomStatusUpdateTool.handler({ classroom: 'org/w26' }, CTX)
    ).rejects.toMatchObject({ kind: 'invalid_params' });
    expect(mocks.setLifecycle).not.toHaveBeenCalled();
  });

  it('changes both columns through the lifecycle service, on the ctx classroom, as the caller', async () => {
    mocks.setLifecycle.mockResolvedValue({ status: 'LOCKED', is_archived: true });

    const payload = parse(
      await classroomStatusUpdateTool.handler(
        { classroom: 'org/w26', status: 'LOCKED', is_archived: true },
        CTX
      )
    );
    expect(payload).toMatchObject({ status: 'LOCKED', is_archived: true });
    // The service gates going ACTIVE and writes the audit row, so the web
    // route and this tool cannot disagree.
    expect(mocks.setLifecycle).toHaveBeenCalledWith({
      classroomId: 'class-1',
      status: 'LOCKED',
      isArchived: true,
      actorUserId: CTX.viewer.userId,
      tool: 'classroom_status_update',
    });
    expect(mocks.classroomUpdate).not.toHaveBeenCalled();
  });

  it('hands the lifecycle service the admin viewing as the caller', async () => {
    mocks.setLifecycle.mockResolvedValue({ status: 'LOCKED', is_archived: true });

    await classroomStatusUpdateTool.handler(
      { classroom: 'org/w26', status: 'LOCKED', is_archived: true },
      { ...CTX, viewer: { ...CTX.viewer, impersonatedBy: 'admin-1' } }
    );
    expect(mocks.setLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: CTX.viewer.userId, impersonatedBy: 'admin-1' })
    );
  });

  it('sets only the column provided', async () => {
    await classroomStatusUpdateTool.handler({ classroom: 'org/w26', is_archived: true }, CTX);
    expect(mocks.setLifecycle.mock.calls[0][0]).toMatchObject({
      status: undefined,
      isArchived: true,
    });
  });

  it('never forwards extra argument keys', async () => {
    await classroomStatusUpdateTool.handler(
      {
        classroom: 'org/w26',
        status: 'LOCKED',
        slug: 'hijacked',
        git_org_id: 'other-org',
      } as unknown as Parameters<typeof classroomStatusUpdateTool.handler>[0],
      CTX
    );

    const args = mocks.setLifecycle.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(args).sort()).toEqual([
      'actorUserId',
      'classroomId',
      'isArchived',
      'status',
      'tool',
    ]);
  });

  it('accepts only the three lifecycle statuses and is marked idempotent', () => {
    const status = classroomStatusUpdateTool.inputSchema.status;
    for (const value of ['ACTIVE', 'LOCKED', 'UNPUBLISHED']) {
      expect(status.safeParse(value).success).toBe(true);
    }
    expect(status.safeParse('ARCHIVED').success).toBe(false);
    expect(status.safeParse('DELETED').success).toBe(false);
    expect(classroomStatusUpdateTool.annotations?.idempotent).toBe(true);
  });

  it("answers forbidden, with the service's sentence, when the Free plan's active class is taken", async () => {
    const sentence = 'The Free plan includes one active class at a time.';
    mocks.setLifecycle.mockRejectedValue(
      Object.assign(new Error(sentence), { code: 'PLAN_ACTIVE_CLASSROOM_LIMIT' })
    );

    await expect(
      classroomStatusUpdateTool.handler({ classroom: 'org/w26', status: 'ACTIVE' }, CTX)
    ).rejects.toMatchObject({ kind: 'forbidden', message: sentence });
  });
});

describe('org_repo_settings_update', () => {
  const ORG = { id: 'gorg-1', login: 'myorg', github_installation_id: '123' };
  // The confirm gate lives in the schema; the handler takes it already parsed.
  const BASE = { classroom: 'org/w26', confirm: true as const };

  beforeEach(() => {
    mocks.classroomFindById.mockResolvedValue({ id: 'class-1', git_organization: ORG });
  });

  it('requires at least one field', async () => {
    await expect(orgRepoSettingsUpdateTool.handler(BASE, CTX)).rejects.toMatchObject({
      kind: 'invalid_params',
    });
    expect(mocks.updateOrgRepoSettings).not.toHaveBeenCalled();
  });

  it('applies an exact object to the ctx classroom organization with the caller token', async () => {
    const payload = parse(
      await orgRepoSettingsUpdateTool.handler(
        { ...BASE, default_repository_permission: 'read' },
        CTX
      )
    );
    expect(payload).toMatchObject({
      success: true,
      organization: 'myorg',
      settings: { default_repository_permission: 'read' },
    });

    expect(mocks.classroomFindById).toHaveBeenCalledWith('class-1');
    // The caller's own GitHub token, looked up by the ctx viewer.
    expect(mocks.getGitHubTokenForUser).toHaveBeenCalledWith('owner-1');
    const [call] = mocks.updateOrgRepoSettings.mock.calls[0] as [
      { gitOrganization: unknown; userToken: unknown; input: Record<string, unknown> },
    ];
    expect(call.gitOrganization).toBe(ORG);
    expect(call.userToken).toBe('ghu_owner');
    expect(call.input).toEqual({ default_repository_permission: 'read' });
    // The App installation is never used for the change.
    expect(mocks.getGitProvider).not.toHaveBeenCalled();
  });

  it('never forwards extra argument keys', async () => {
    await orgRepoSettingsUpdateTool.handler(
      {
        ...BASE,
        members_can_create_repositories: true,
        billing_email: 'nope@x.edu',
        org: 'other-org',
      } as unknown as Parameters<typeof orgRepoSettingsUpdateTool.handler>[0],
      CTX
    );
    // Neither the stray keys nor `confirm` reach the service.
    const [call] = mocks.updateOrgRepoSettings.mock.calls[0] as [{ input: unknown }];
    expect(call.input).toEqual({ members_can_create_repositories: true });
  });

  it('asks the caller to sign in on the web again when there is no usable token', async () => {
    mocks.getGitHubTokenForUser.mockResolvedValue(null);
    mocks.updateOrgRepoSettings.mockRejectedValue(
      new OrgRepoSettingsError('NO_GITHUB_TOKEN', 'Your GitHub sign-in has expired.')
    );
    await expect(
      orgRepoSettingsUpdateTool.handler({ ...BASE, members_can_create_repositories: false }, CTX)
    ).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'NO_GITHUB_TOKEN',
      message:
        'Your GitHub sign-in has expired. Sign in to Classmoji on the web again, then retry.',
    });
    const [call] = mocks.updateOrgRepoSettings.mock.calls[0] as [{ userToken: unknown }];
    expect(call.userToken).toBeNull();
    // No token was sent, so there is nothing GitHub refused to clear.
    expect(mocks.clearRevokedTokenForUser).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('clears the stored token only if it is still the one GitHub refused', async () => {
    mocks.updateOrgRepoSettings.mockRejectedValue(
      new OrgRepoSettingsError('NO_GITHUB_TOKEN', 'Your GitHub sign-in has expired.', 401)
    );
    await expect(
      orgRepoSettingsUpdateTool.handler({ ...BASE, members_can_create_repositories: false }, CTX)
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'NO_GITHUB_TOKEN' });
    expect(mocks.clearRevokedTokenForUser).toHaveBeenCalledWith('owner-1', 'ghu_owner');
  });

  it('still asks the caller to sign in again when clearing the token fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.updateOrgRepoSettings.mockRejectedValue(
      new OrgRepoSettingsError('NO_GITHUB_TOKEN', 'Your GitHub sign-in has expired.', 401)
    );
    mocks.clearRevokedTokenForUser.mockRejectedValue(new Error('database unavailable'));
    await expect(
      orgRepoSettingsUpdateTool.handler({ ...BASE, members_can_create_repositories: false }, CTX)
    ).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'NO_GITHUB_TOKEN',
      message:
        'Your GitHub sign-in has expired. Sign in to Classmoji on the web again, then retry.',
    });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('reports a refused change as forbidden and keeps the stored token', async () => {
    const message =
      "GitHub didn't allow this change. Only organization owners can change these settings, and the Classmoji app needs access to the organization.";
    mocks.updateOrgRepoSettings.mockRejectedValue(
      new OrgRepoSettingsError('NOT_ORG_OWNER', message)
    );
    await expect(
      orgRepoSettingsUpdateTool.handler({ ...BASE, default_repository_permission: 'none' }, CTX)
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'NOT_ORG_OWNER', message });
    expect(mocks.clearRevokedTokenForUser).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('maps a GitHub rate limit to rate_limited', async () => {
    mocks.updateOrgRepoSettings.mockRejectedValue(
      new OrgRepoSettingsError('RATE_LIMITED', 'GitHub is rate limiting requests right now.')
    );
    await expect(
      orgRepoSettingsUpdateTool.handler({ ...BASE, default_repository_permission: 'none' }, CTX)
    ).rejects.toMatchObject({ kind: 'rate_limited', code: 'RATE_LIMITED' });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('maps a missing organization or App installation to invalid_params', async () => {
    for (const code of ['NO_ORGANIZATION', 'APP_NOT_INSTALLED']) {
      mocks.updateOrgRepoSettings.mockRejectedValueOnce(new OrgRepoSettingsError(code, 'no'));
      await expect(
        orgRepoSettingsUpdateTool.handler({ ...BASE, members_can_create_repositories: false }, CTX)
      ).rejects.toMatchObject({ kind: 'invalid_params', code });
    }
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('maps other GitHub failures to internal', async () => {
    mocks.updateOrgRepoSettings.mockRejectedValue(
      new OrgRepoSettingsError('GITHUB_ERROR', "GitHub couldn't apply the change (boom).")
    );
    await expect(
      orgRepoSettingsUpdateTool.handler({ ...BASE, default_repository_permission: 'none' }, CTX)
    ).rejects.toMatchObject({ kind: 'internal', code: 'GITHUB_ERROR' });
  });

  it('enforces a strict permission enum', () => {
    const permission = orgRepoSettingsUpdateTool.inputSchema.default_repository_permission;
    for (const value of ['none', 'read', 'write']) {
      expect(permission.safeParse(value).success).toBe(true);
    }
    expect(permission.safeParse('admin').success).toBe(false);
    expect(permission.safeParse('READ').success).toBe(false);
  });

  it('is annotated openWorld and destructive (it changes the whole organization)', () => {
    expect(orgRepoSettingsUpdateTool.annotations?.openWorld).toBe(true);
    expect(orgRepoSettingsUpdateTool.annotations?.destructive).toBe(true);
  });

  it('requires confirm:true in the schema', () => {
    // The registry validates inputSchema before the handler runs, so the gate
    // lives in the schema: only the literal `true` is accepted.
    const confirm = orgRepoSettingsUpdateTool.inputSchema.confirm;
    expect(confirm.safeParse(true).success).toBe(true);
    expect(confirm.safeParse(false).success).toBe(false);
    expect(confirm.safeParse(undefined).success).toBe(false);
  });

  it('says in its description that the change is organization-wide, immediate and runs as the caller', () => {
    expect(orgRepoSettingsUpdateTool.description).toContain('IMMEDIATELY');
    expect(orgRepoSettingsUpdateTool.description).toContain('ORGANIZATION-WIDE');
    expect(orgRepoSettingsUpdateTool.description).toContain('own GitHub account');
    expect(orgRepoSettingsUpdateTool.description).toContain('owner of the GitHub organization');
  });

  it('keeps its description under 1,500 bytes', () => {
    expect(Buffer.byteLength(orgRepoSettingsUpdateTool.description, 'utf8')).toBeLessThan(1500);
  });

  it('hands the service the ctx classroom and its actor, and writes no row itself', async () => {
    mocks.updateOrgRepoSettings.mockResolvedValue({
      org: 'myorg',
      changes: { default_repository_permission: { from: 'read', to: 'none' } },
      settings: { default_repository_permission: 'none' },
      value: 'default_repository_permission=none',
      audit: WRITTEN,
    });
    const ctx = { ...CTX } as ToolContext;
    const payload = parse(
      await orgRepoSettingsUpdateTool.handler(
        { ...BASE, default_repository_permission: 'none' },
        ctx
      )
    );
    const [call] = mocks.updateOrgRepoSettings.mock.calls[0] as [Record<string, unknown>];
    expect(call.classroomId).toBe('class-1');
    expect(call.actor).toEqual(actorFor('org_repo_settings_update'));
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(ctx.auditIncomplete).toBeUndefined();
    expect(payload).toEqual({
      success: true,
      organization: 'myorg',
      updated_fields: ['default_repository_permission'],
      settings: { default_repository_permission: 'none' },
      message:
        "Updated organization-wide Github settings for 'myorg' — this affects every classroom and repository in that organization.",
    });
  });

  it('marks the call when the service could not write its row', async () => {
    mocks.updateOrgRepoSettings.mockResolvedValue({
      org: 'myorg',
      changes: {},
      settings: { members_can_create_repositories: true },
      value: 'members_can_create_repositories=true',
      audit: { written: 0, missed: 1 },
    });
    const ctx = { ...CTX } as ToolContext;
    await orgRepoSettingsUpdateTool.handler(
      { ...BASE, members_can_create_repositories: true },
      ctx
    );
    expect(ctx.auditIncomplete).toBe(true);
  });
});
