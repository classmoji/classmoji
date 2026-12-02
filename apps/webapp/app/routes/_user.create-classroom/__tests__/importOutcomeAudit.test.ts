/**
 * Who records how a class-to-class import ended. The background run writes
 * that row (packages/tasks classroom-import), so the create flow hands it the
 * creator's actor (`web:classroom.import`, OWNER of the new classroom). A job
 * this request itself ends FAILED (no worker configured, or the hand-off
 * threw) never reaches a run, so the request writes the same row:
 * IMPORT_JOB / UPDATE, `event: 'import_finished'`, in the NEW classroom,
 * never the source.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  jobCreate: vi.fn(),
  jobUpdate: vi.fn(),
  trigger: vi.fn(),
  triggerConfigured: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  ensureDefaultScale: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    importJob: {
      create: (...a: unknown[]) => mocks.jobCreate(...a),
      update: (...a: unknown[]) => mocks.jobUpdate(...a),
    },
    page: { count: async () => 0 },
    slide: { count: async () => 0 },
    repository: { findMany: async () => [] },
  }),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    emojiMapping: { ensureDefaultScale: (...a: unknown[]) => mocks.ensureDefaultScale(...a) },
    templateImport: { groupTemplateRefs: () => [] },
  },
  describeTokenMintError: () => '',
  getGitProvider: () => ({}),
}));
vi.mock('@classmoji/services/import-progress', async importOriginal => importOriginal());
vi.mock('@classmoji/services/trigger-config', () => ({
  isTriggerConfigured: () => mocks.triggerConfigured(),
}));
vi.mock('@classmoji/tasks', () => ({
  default: { classroomImportTask: { trigger: (...a: unknown[]) => mocks.trigger(...a) } },
}));
vi.mock('~/utils/classroomProFlag.server', () => ({ quizzesVisibleOrThrow: async () => true }));
vi.mock('~/utils/helpers', () => ({
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('~/utils/auditActor.server', () => ({
  auditActor: async (
    _request: Request,
    gate: { userId: string; membership: { role: string } },
    tool: string
  ) => ({ userId: gate.userId, role: gate.membership.role, tool, impersonatedBy: null }),
}));
vi.mock('../sourceAccess', async () => ({
  resolveSourceAccess: vi.fn(),
  SOURCE_ROLES: ['OWNER', 'TEACHER'],
  API_KEYS_STRIPPED_WARNING: (await import('@classmoji/services/import-progress'))
    .API_KEYS_STRIPPED_NOTE,
}));

const { runClassroomImport } = await import('../importFlow.server');

const NEW_CLASSROOM = { id: 'class-new', slug: 'cs-new' };
const SOURCE = 'class-source';

const importModules = () =>
  runClassroomImport({
    request: new Request('http://localhost/create-classroom', { method: 'POST' }),
    state: {
      sourceClassroomId: SOURCE,
      configSelections: {},
      contentSelections: { modules: true },
      anyConfigSelected: false,
      requestedRepos: [],
      importRequested: true,
      importWarnings: [],
      unreachableSourceOrg: null,
      githubUnavailableNote: null,
    },
    classroom: NEW_CLASSROOM,
    gitOrgLogin: 'acme',
    userId: 'creator-1',
  });

const storedJob = (status: string) => ({
  id: 'job-1',
  classroom_id: NEW_CLASSROOM.id,
  source_classroom_id: SOURCE,
  requested_by: 'creator-1',
  status,
  phase: null,
  progress: { phases: {}, counts: { repositories: 0 } },
  warnings: [],
});

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.jobCreate.mockResolvedValue(storedJob('PENDING'));
  mocks.jobUpdate.mockResolvedValue(storedJob('FAILED'));
  mocks.triggerConfigured.mockReturnValue(true);
  mocks.trigger.mockResolvedValue({ id: 'run-1' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const FAILED_ROW = {
  request: expect.any(Request),
  classroomId: NEW_CLASSROOM.id,
  userId: 'creator-1',
  role: 'OWNER',
  action: 'UPDATE',
  resourceType: 'IMPORT_JOB',
  resourceId: 'job-1',
  metadata: {
    tool: 'web:classroom.import',
    event: 'import_finished',
    status: 'failed',
    source_classroom_id: SOURCE,
    counts: {
      settings: false,
      repositories: 0,
      assignments: 0,
      quizzes: 0,
      grade_mappings: 0,
      calendar_events: 0,
      pages: 0,
      slides: 0,
      modules: 0,
      duplicated_templates: 0,
    },
    warnings: 0,
    notes: 0,
    failed_phase: 'start',
  },
};

describe('class-to-class import: who records how it ended', () => {
  it("hands the run the creator's actor, and writes no row of its own", async () => {
    const result = await importModules();

    expect(result.importJobId).toBe('job-1');
    expect(mocks.trigger).toHaveBeenCalledExactlyOnceWith({
      importJobId: 'job-1',
      auditActor: {
        userId: 'creator-1',
        role: 'OWNER',
        tool: 'web:classroom.import',
        impersonatedBy: null,
      },
    });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('no worker configured: the job fails here, and this request writes its row in the new classroom', async () => {
    mocks.triggerConfigured.mockReturnValue(false);

    await importModules();

    expect(mocks.trigger).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledExactlyOnceWith(FAILED_ROW);
  });

  it('the hand-off throws: the same row, with no error text', async () => {
    mocks.trigger.mockRejectedValue(new Error('trigger down: token tr_secret'));

    await importModules();

    expect(mocks.addClassroomAuditLog).toHaveBeenCalledExactlyOnceWith(FAILED_ROW);
    expect(JSON.stringify(mocks.addClassroomAuditLog.mock.calls)).not.toContain('tr_secret');
  });

  it('no row when the failure could not be saved on the job', async () => {
    mocks.trigger.mockRejectedValue(new Error('trigger down'));
    mocks.jobUpdate.mockRejectedValue(new Error('database away'));

    await importModules();

    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it("the row is written after the hand-off's try: a failed write is never taken for a failed hand-off", async () => {
    mocks.triggerConfigured.mockReturnValue(false);
    mocks.addClassroomAuditLog.mockRejectedValue(new Error('audit away'));

    await expect(importModules()).rejects.toThrow('audit away');
    // The job was marked FAILED once, by the no-worker branch, and not again
    // with the write's error as if the hand-off had thrown.
    expect(mocks.jobUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.jobUpdate.mock.calls[0][0].data.error).not.toContain('audit away');
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
  });

  it('never writes in the source classroom', async () => {
    mocks.triggerConfigured.mockReturnValue(false);
    await importModules();
    for (const [row] of mocks.addClassroomAuditLog.mock.calls) {
      expect(row.classroomId).not.toBe(SOURCE);
    }
  });
});
