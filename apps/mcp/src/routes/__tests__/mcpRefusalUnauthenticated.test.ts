/**
 * An unauthenticated call writes no audit row: POST /mcp answers 401 from the
 * bearer check before any server is built, so the registry's refusal hook
 * (mcp/refusalAudit.ts) never runs. The registry is the real one.
 */

import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { UnauthorizedError } from '../../mcp/errors.ts';

const mocks = vi.hoisted(() => ({
  resolveViewer: vi.fn(),
  auditCreate: vi.fn(),
  nonMember: vi.fn(),
  findAll: vi.fn(),
}));

vi.mock('../../auth/resolveViewer.ts', () => ({
  resolveViewer: (...args: unknown[]) => mocks.resolveViewer(...args),
}));
vi.mock('../../resources/index.ts', () => ({ registerAllResources: vi.fn() }));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroom: { findAll: (...a: unknown[]) => mocks.findAll(...a), findByUserId: async () => [] },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      record: (...a: unknown[]) => mocks.auditCreate(...a),
      recordNonMemberRefusal: (...a: unknown[]) => mocks.nonMember(...a),
    },
  },
}));

const { registerToolDefinition } = await import('../../mcp/registry.ts');
const { default: mcpRoutes } = await import('../mcp.ts');

registerToolDefinition({
  name: 't_unauth_staff_read',
  title: 'Staff read',
  description: 'teaching team only',
  scope: 'read',
  roles: ['OWNER', 'TEACHER', 'ASSISTANT'],
  inputSchema: { classroom: z.string() },
  handler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
});

describe('an unauthenticated call', () => {
  it('is answered 401 and writes no audit row', async () => {
    mocks.resolveViewer.mockRejectedValue(new UnauthorizedError('Missing or invalid access token'));
    const fastify = Fastify();
    await fastify.register(mcpRoutes);
    const res = await fastify.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 't_unauth_staff_read', arguments: { classroom: 'org/x' } },
      }),
    });
    expect(res.statusCode).toBe(401);
    expect(mocks.findAll).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.nonMember).not.toHaveBeenCalled();
    await fastify.close();
  });
});
