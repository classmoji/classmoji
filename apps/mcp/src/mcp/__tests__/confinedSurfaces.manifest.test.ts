/**
 * Every tool and resource that names no classroom (`roles: null`) is
 * classified for a confined launch session's token (an LMS learner's turn):
 * the identity surfaces, which list its one classroom, are open to it; every
 * other one acts on the person's account as a whole and is refused it. A new
 * `roles: null` surface fails this test until someone decides which it is.
 *
 * Read from the registry after every tool and resource is registered, so a
 * mirror tool that inherits `roles: null` from its resource (`my_classrooms`)
 * is listed too. Then, through a real McpServer: a confined viewer is not
 * offered the refused ones, and a call or read of one is refused before its
 * handler runs. The viewer is built by hand with both scopes and a client
 * that is not Ask Moji's, so neither the scope check nor the Ask Moji listing
 * is what refuses it.
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Viewer } from '../../auth/resolveViewer.ts';

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

const registry = await import('../registry.ts');
const { registerAllTools } = await import('../../tools/index.ts');
const { registerAllResources } = await import('../../resources/index.ts');

/** Open to a confined token: they list its one classroom only. */
const OPEN_TO_CONFINED = ['me', 'my_classrooms', 'whoami'];

/** Refused to a confined token, and why. */
const REFUSED_TO_CONFINED: Record<string, string> = {
  billing_status: "the person's own plan, card and receipts",
  classroom_create: 'creates a class on the account',
  classroom_create_options: "the account's organizations and classes to copy",
  feedback_read: 'the platform feedback board',
  feedback_write: 'the platform feedback board',
  feedback_delete: 'the platform feedback board',
};

/**
 * Classroom-bound tools refused to a confined token all the same, because the
 * web refuses that session the screen they mirror.
 */
const BOUND_REFUSED_TO_CONFINED: Record<string, string> = {
  lexicon_list: 'the Lexicon page, which the pages host refuses a confined session',
  lexicon_know_set: '/api/lexicon-know, which the pages host refuses a confined session',
};

const TERM = '0b8e3f9a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';

/** Arguments that pass a tool's input schema, so the call reaches the registry's checks. */
const CALL_ARGS: Record<string, Record<string, unknown>> = {
  classroom_create: { provider: 'github', dry_run: true, name: 'A class' },
  feedback_write: { action: 'post', title: 'A request', body: 'Please' },
  lexicon_list: { classroom: 'org/class-a' },
  lexicon_know_set: { classroom: 'org/class-a', term_id: TERM, known: true },
};

const CONFINED: Viewer = {
  userId: 'learner-1',
  clientId: 'some-client',
  tokenKind: 'internal',
  scopes: new Set(['read', 'write']),
  confined: { sessionId: 'conf-1', classroomId: 'class-a' },
};
const FULL: Viewer = { ...CONFINED, confined: null };

let unbound: string[] = [];

beforeAll(() => {
  registerAllTools();
  registerAllResources();
  unbound = [
    ...registry.listToolDefinitions().filter(d => d.roles === null),
    ...registry.listResourceDefinitions().filter(d => d.roles === null),
  ]
    .map(d => d.name)
    .sort();
});

describe('the roles: null manifest', () => {
  // MUTATION: add a roles: null tool without classifying it → fails.
  it('classifies every tool and resource that names no classroom', () => {
    expect(unbound).toEqual([...OPEN_TO_CONFINED, ...Object.keys(REFUSED_TO_CONFINED)].sort());
  });

  // MUTATION: drop a tool from CONFINED_REFUSED_BOUND_SURFACES → fails.
  it('refuses exactly the listed classroom-bound tools to a confined token', () => {
    expect([...registry.CONFINED_REFUSED_BOUND_SURFACES].sort()).toEqual(
      Object.keys(BOUND_REFUSED_TO_CONFINED).sort()
    );
  });

  // MUTATION: add a surface to CONFINED_UNBOUND_SURFACES → fails.
  it('opens exactly the identity surfaces to a confined token', () => {
    expect([...registry.CONFINED_UNBOUND_SURFACES].sort()).toEqual(OPEN_TO_CONFINED);
  });

  it('refuses every other one to a confined token, and nothing to a full one', () => {
    const defs = [...registry.listToolDefinitions(), ...registry.listResourceDefinitions()];
    for (const def of defs) {
      expect(registry.refusedToConfined(def, FULL), def.name).toBe(false);
      expect(registry.refusedToConfined(def, CONFINED), def.name).toBe(
        (def.roles === null && !OPEN_TO_CONFINED.includes(def.name)) ||
          def.name in BOUND_REFUSED_TO_CONFINED
      );
    }
  });
});

const REFUSED = [...Object.keys(REFUSED_TO_CONFINED), ...Object.keys(BOUND_REFUSED_TO_CONFINED)];

async function connect(viewer: Viewer): Promise<Client> {
  const server = registry.buildMcpServer(viewer);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'confined-test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

describe('a confined token through the server', () => {
  // MUTATION: drop the listing filter in buildMcpServer → fails.
  it('is not offered the refused surfaces, and is offered the identity ones', async () => {
    const client = await connect(CONFINED);
    const tools = (await client.listTools()).tools.map(t => t.name);
    for (const name of REFUSED) expect(tools).not.toContain(name);
    expect(tools).toEqual(expect.arrayContaining(['whoami', 'my_classrooms']));
    const resources = (await client.listResources()).resources.map(r => r.name);
    expect(resources).toContain('me');

    const full = await connect(FULL);
    const fullTools = (await full.listTools()).tools.map(t => t.name);
    expect(fullTools).toEqual(expect.arrayContaining(REFUSED));
  });

  // MUTATION: drop the call-time check in runHandler → the handler runs; fails.
  it.each(REFUSED)('is refused %s at call time, before its handler', async name => {
    const def = registry.listToolDefinitions().find(d => d.name === name);
    if (!def) throw new Error(`${name} is not registered`);
    const handler = vi.spyOn(def, 'handler');
    // Built for a full session, so the tool is registered; the viewer is
    // confined before the call, so the listing is not what refuses it.
    const viewer: Viewer = { ...FULL };
    const client = await connect(viewer);
    viewer.confined = CONFINED.confined;
    const result = await client.callTool({ name, arguments: CALL_ARGS[name] ?? {} });
    expect(handler).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(JSON.parse(text)).toMatchObject({ error: 'forbidden' });
    expect(text).toContain('not available in a class opened from an LMS');
    handler.mockRestore();
  });
});
