/**
 * Call a tool the way a client does: through a real McpServer built by the
 * registry (scope, rate limit, classroom and role resolution, the mutation
 * gate, and the `audit_incomplete` a write's missed service row adds), over
 * the SDK's in-memory transport.
 *
 * For a tool test whose `@classmoji/services` fake also answers the classroom
 * lookup the registry makes (`ClassmojiService.classroom.findAll`, `getTimeZone`,
 * `getClassroomForUI`, `classroomMembership.findByClassroomAndUser`). Each
 * tool is registered once per test file, the first time it is called.
 */
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import type { ToolDefinition } from '../../mcp/registry.ts';

const registered = new Set<string>();

export interface RegistryCallResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

export async function callThroughRegistry(
  def: { name: string },
  args: Record<string, unknown>,
  userId: string
): Promise<RegistryCallResult> {
  const { buildMcpServer, registerToolDefinition } = await import('../../mcp/registry.ts');
  const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
  if (!registered.has(def.name)) {
    registerToolDefinition(def as unknown as ToolDefinition<never>);
    registered.add(def.name);
  }
  resetRateLimits();
  const server = buildMcpServer({
    userId,
    clientId: 'c',
    scopes: new Set(['read', 'write']),
  } as never);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'registry-call', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.callTool({ name: def.name, arguments: args })) as RegistryCallResult;
  } finally {
    await client.close();
  }
}

/** The JSON a tool result's first block carries. */
export const resultJson = (result: RegistryCallResult) => JSON.parse(result.content[0].text);
