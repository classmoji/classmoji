/**
 * `import_job_get` and `import_job_retry`, through the real registry: OWNER
 * only (a TEACHER or ASSISTANT is refused, and the refusal recorded), the job
 * always the one of the classroom the registry resolved (an owner of X never
 * reaches Y's), shown as an agent reads it (never the source's ids, the
 * request or who asked), and a retry's answers mapped: 409, 502, the
 * background service not configured, a missed row.
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { ASK_MOJI_CLIENT_ID } from '@classmoji/auth/mcp-token';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@classmoji/database/client';
import type { Viewer } from '../../auth/resolveViewer.ts';

const mocks = vi.hoisted(() => ({
  findAll: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  auditCreate: vi.fn(),
  nonMember: vi.fn(),
  retry: vi.fn(),
  triggerConfigured: true,
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services/trigger-config', () => ({
  isTriggerConfigured: () => mocks.triggerConfigured,
}));

vi.mock('@classmoji/services', async () => {
  const real =
    await import('../../../../../packages/services/src/classmoji/classroomImport.service.ts');
  return {
    GitHubProvider: {},
    ClassmojiService: {
      classroom: {
        findAll: (...a: unknown[]) => mocks.findAll(...a),
        getClassroomForUI: (c: unknown) => c,
        getTimeZone: async () => null,
        findByUserId: async () => [],
      },
      classroomMembership: {
        findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
        rolesInClassroom: async () => [],
      },
      classroomImport: { retry: mocks.retry, toAgentJobView: real.toAgentJobView },
      audit: {
        create: (...a: unknown[]) => mocks.auditCreate(...a),
        recordNonMemberRefusal: (...a: unknown[]) => mocks.nonMember(...a),
        record: (row: unknown) =>
          import('../../__tests__/support/auditRecord.ts').then(m =>
            m.recordThrough(r => mocks.auditCreate(r))(row)
          ),
      },
    },
  };
});

const { importJobGetTool, importJobRetryTool } = await import('../importJobs.ts');
const { buildMcpServer, registerToolDefinition, toolAnnotations, hiddenFromClient } =
  await import('../../mcp/registry.ts');
const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
const { prismaCallsFor, resetPrismaStub, setPrismaRows } =
  await import('../../__tests__/prismaSchemaStub.ts');
const { POLL_TOOLS, gateToolCalls } = await import('../../routes/toolCallGate.ts');
const { ToolInputBudget } = await import('../../mcp/inputLimits.ts');

const CLASS_X = { id: 'class-x', slug: 'x', status: 'ACTIVE' };
const CLASS_Y = { id: 'class-y', slug: 'y', status: 'ACTIVE' };
const MEMBERSHIPS: Array<{ classroom_id: string; user_id: string; role: Role }> = [
  { classroom_id: 'class-x', user_id: 'owner-x', role: 'OWNER' },
  { classroom_id: 'class-x', user_id: 'teacher-x', role: 'TEACHER' },
  { classroom_id: 'class-x', user_id: 'ta-x', role: 'ASSISTANT' },
  { classroom_id: 'class-y', user_id: 'owner-y', role: 'OWNER' },
];

/** A job row as the database holds it: the run's own keys included. */
const jobRow = (classroomId: string, extra: Record<string, unknown> = {}) => ({
  id: `job-${classroomId}`,
  classroom_id: classroomId,
  status: 'FAILED',
  phase: 'pages',
  progress: {
    phases: { pages: { status: 'failed', done: 2, total: 5 } },
    counts: { pages: 2 },
    id_maps: { pages: { 'source-page': 'new-page' } },
    start_page_source_id: 'source-start-page',
    modules_ordered: true,
  },
  warnings: ['Page "Week 1" could not be copied'],
  error: 'Github refused',
  updated_at: new Date(),
  selections: { config: { apiKeys: true } },
  requested_by: 'owner-x',
  source_classroom_id: 'source-classroom',
  ...extra,
});

let jobs: Record<string, ReturnType<typeof jobRow>> = {};

beforeAll(() => {
  registerToolDefinition(importJobGetTool as never);
  registerToolDefinition(importJobRetryTool as never);
});

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimits();
  resetPrismaStub();
  mocks.triggerConfigured = true;
  jobs = { 'class-x': jobRow('class-x'), 'class-y': jobRow('class-y') };
  mocks.findAll.mockImplementation(async (where: { slug: string }) =>
    [CLASS_X, CLASS_Y].filter(c => c.slug === where.slug)
  );
  mocks.findByClassroomAndUser.mockImplementation(
    async (classroomId: string, userId: string, roles: Role[]) => {
      const m = MEMBERSHIPS.find(
        r => r.classroom_id === classroomId && r.user_id === userId && roles.includes(r.role)
      );
      return m ? { id: `m-${classroomId}-${userId}`, ...m } : null;
    }
  );
  mocks.auditCreate.mockResolvedValue({ id: 'row' });
  mocks.nonMember.mockResolvedValue({ written: true });
  mocks.retry.mockResolvedValue({
    status: 200,
    // The web's view: the run's id maps and all. Never passed on.
    body: { id: 'job-class-x', progress: jobs['class-x'].progress },
    audit: { written: 1, missed: 0 },
  });
  setPrismaRows({
    importJob: {
      findUnique: (args: { where: { classroom_id: string } }) =>
        jobs[args.where.classroom_id] ?? null,
    },
  });
});

const viewer = (userId: string, overrides: Partial<Viewer> = {}): Viewer => ({
  userId,
  clientId: 'personal-client',
  scopes: new Set(['read', 'write']),
  ...overrides,
});

async function call(v: Viewer, name: string, args: Record<string, unknown>) {
  const server = buildMcpServer(v);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'import-jobs-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    return { isError: result.isError, json: JSON.parse(result.content[0].text) };
  } finally {
    await client.close();
  }
}

const jobQueries = () =>
  prismaCallsFor('importJob', 'findUnique').map(
    c => (c.args as { where: { classroom_id: string } }).where.classroom_id
  );

const refusals = () =>
  mocks.auditCreate.mock.calls
    .map(
      ([r]) => r as { action?: string; role?: string; data?: { reason?: string; tool?: string } }
    )
    .filter(r => r.action === 'ACCESS_DENIED');

describe('import_job_get', () => {
  it("reads the owner's own classroom's job, as an agent reads it", async () => {
    const { isError, json } = await call(viewer('owner-x'), 'import_job_get', {
      classroom: 'org/x',
    });
    expect(isError).toBeFalsy();
    expect(jobQueries()).toEqual(['class-x']);
    expect(json.job).toMatchObject({
      id: 'job-class-x',
      status: 'FAILED',
      retryable: true,
      warnings: ['Page "Week 1" could not be copied'],
      error: 'Github refused',
    });
    const text = JSON.stringify(json);
    for (const key of [
      'id_maps',
      'start_page_source_id',
      'modules_ordered',
      'selections',
      'requested_by',
      'source_classroom_id',
      'source-start-page',
      'source-classroom',
    ]) {
      expect(text).not.toContain(key);
    }
    // Reading one's own classroom's import writes no row.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('answers job null when the classroom has no import', async () => {
    delete jobs['class-x'];
    const { json } = await call(viewer('owner-x'), 'import_job_get', { classroom: 'org/x' });
    expect(json.job).toBeNull();
  });

  it("an owner of X never reaches Y's job", async () => {
    const { isError } = await call(viewer('owner-x'), 'import_job_get', { classroom: 'org/y' });
    expect(isError).toBe(true);
    expect(jobQueries()).toEqual([]);
  });

  it.each(['teacher-x', 'ta-x'])('refuses %s, and records the refusal', async userId => {
    const { isError, json } = await call(viewer(userId), 'import_job_get', { classroom: 'org/x' });
    expect(isError).toBe(true);
    expect(json.error).toBe('forbidden');
    expect(jobQueries()).toEqual([]);
    expect(refusals()).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ tool: 'import_job_get' }) }),
    ]);
  });

  it('is refused under View as (recorded), and never offered to Ask Moji', async () => {
    const { isError, json } = await call(
      viewer('owner-x', { scopes: new Set(['read']), impersonatedBy: 'admin-1' }),
      'import_job_get',
      { classroom: 'org/x' }
    );
    expect(isError).toBe(true);
    expect(json.code).toBe('IMPERSONATED');
    expect(jobQueries()).toEqual([]);
    expect(refusals()).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ reason: 'impersonating' }) }),
    ]);
    for (const name of ['import_job_get', 'import_job_retry']) {
      expect(hiddenFromClient(name, { clientId: ASK_MOJI_CLIENT_ID })).toBe(true);
    }
  });

  it('is a status poll the tools/call budget lets through', () => {
    expect(POLL_TOOLS.get('import_job_get')).toBe(1);
    const gate = (name: string, args: Record<string, unknown>) =>
      gateToolCalls(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        {
          userId: 'poller',
          clientId: 'c',
          log: { warn: () => {} } as never,
          budget: new ToolInputBudget(),
        }
      ).ok;
    // Spend the caller's whole tools/call budget.
    while (gate('whoami', {})) {
      /* spend */
    }
    expect(gate('import_job_get', { classroom: 'org/x' })).toBe(true);
    // Larger arguments are counted like any other call.
    expect(gate('import_job_get', { classroom: 'org/x', extra: 1 })).toBe(false);
  });
});

describe('import_job_retry', () => {
  it("retries the owner's own classroom's job, for them, and answers the agent's view", async () => {
    const { isError, json } = await call(viewer('owner-x'), 'import_job_retry', {
      classroom: 'org/x',
    });
    expect(isError).toBeFalsy();
    expect(mocks.retry).toHaveBeenCalledTimes(1);
    const [job, actor] = mocks.retry.mock.calls[0];
    expect(job).toMatchObject({ id: 'job-class-x', classroom_id: 'class-x' });
    expect(actor).toEqual({
      userId: 'owner-x',
      role: 'OWNER',
      tool: 'import_job_retry',
      impersonatedBy: null,
      clientId: 'personal-client',
      via: 'mcp',
    });
    expect(json).toMatchObject({ retried: true, job: { id: 'job-class-x' } });
    expect(json.next).toMatch(/import_job_get/);
    expect(JSON.stringify(json)).not.toContain('id_maps');
  });

  it("an owner of X never retries Y's job", async () => {
    const { isError } = await call(viewer('owner-x'), 'import_job_retry', { classroom: 'org/y' });
    expect(isError).toBe(true);
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it.each(['teacher-x', 'ta-x'])('refuses %s, and records the refusal', async userId => {
    const { isError } = await call(viewer(userId), 'import_job_retry', { classroom: 'org/x' });
    expect(isError).toBe(true);
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(refusals()).toHaveLength(1);
  });

  it('answers a job that cannot be retried (409) as invalid_params', async () => {
    mocks.retry.mockResolvedValue({
      status: 409,
      body: { error: 'Only a failed import can be retried (this one is RUNNING).' },
      audit: { written: 0, missed: 0 },
    });
    const { isError, json } = await call(viewer('owner-x'), 'import_job_retry', {
      classroom: 'org/x',
    });
    expect(isError).toBe(true);
    expect(json).toMatchObject({
      error: 'invalid_params',
      code: 'IMPORT_NOT_RETRYABLE',
      message: 'Only a failed import can be retried (this one is RUNNING).',
      job: { id: 'job-class-x' },
    });
  });

  it('answers a run that could not start (502) as internal, with the job', async () => {
    mocks.retry.mockResolvedValue({
      status: 502,
      body: { id: 'job-class-x', progress: jobs['class-x'].progress },
      audit: { written: 1, missed: 0 },
    });
    const { isError, json } = await call(viewer('owner-x'), 'import_job_retry', {
      classroom: 'org/x',
    });
    expect(isError).toBe(true);
    expect(json).toMatchObject({
      error: 'internal',
      code: 'IMPORT_RESTART_FAILED',
      job: { id: 'job-class-x', status: 'FAILED' },
    });
    expect(JSON.stringify(json)).not.toContain('id_maps');
  });

  it('claims nothing when the background service is not configured', async () => {
    mocks.triggerConfigured = false;
    const { isError, json } = await call(viewer('owner-x'), 'import_job_retry', {
      classroom: 'org/x',
    });
    expect(isError).toBe(true);
    expect(json.code).toBe('IMPORT_SERVICE_UNAVAILABLE');
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(jobQueries()).toEqual([]);
  });

  it('answers not_found when the classroom has no import', async () => {
    delete jobs['class-x'];
    const { json } = await call(viewer('owner-x'), 'import_job_retry', { classroom: 'org/x' });
    expect(json).toMatchObject({ error: 'not_found', code: 'NO_IMPORT' });
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it("marks the answer audit_incomplete when the service's row was missed", async () => {
    mocks.retry.mockResolvedValue({
      status: 200,
      body: { id: 'job-class-x' },
      audit: { written: 0, missed: 1 },
    });
    const { json } = await call(viewer('owner-x'), 'import_job_retry', { classroom: 'org/x' });
    expect(json).toMatchObject({ retried: true, audit_incomplete: true });
  });
});

describe('the job tools', () => {
  it('declare their hints, and keep their descriptions under 1,500 bytes', () => {
    expect(toolAnnotations(importJobGetTool as never)).toEqual({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect(toolAnnotations(importJobRetryTool as never)).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    for (const tool of [importJobGetTool, importJobRetryTool]) {
      expect(Buffer.byteLength(tool.description), tool.name).toBeLessThan(1500);
    }
  });
});
