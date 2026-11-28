/**
 * The route-action reader's comparison rules (the webapp's manifest test pins
 * the rest): a `typeof` check is not an intent, and an intent compared again
 * in a block of its own (a live path, then a git path) is read with the text
 * of both, while one compared again inside its own block stays one mark; the
 * last intent's text ends with the block it guards, the code after it being
 * the path for any other value.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  actionIntents,
  actionSource,
  declarationText,
  exportsAction,
  exportsLoader,
  exportsName,
  loaderSource,
  routeModules,
  stripComments,
} from '../routeActions.ts';

const intentsOf = (source: string) => {
  const code = stripComments(source);
  return actionIntents(declarationText(code, 'action'), code);
};

describe('the route-action reader', () => {
  it("does not read `typeof intent === 'string'` as an intent", () => {
    const found = intentsOf(`
      export const action = async ({ request }) => {
        const intent = (await request.formData()).get('intent');
        if (!(typeof intent === 'string' && READS.has(intent))) refuse();
        if (intent === 'save') return save();
      };
    `);
    expect(found.map(i => i.intent)).toEqual(['save', '*']);
  });

  it('reads an intent compared in two blocks of its own with the text of both', () => {
    const found = intentsOf(`
      export const action = async ({ request }) => {
        const { intent } = await request.json();
        if (live && intent === 'accept') { await live(); return done(); }
        if (intent === 'save') { await save(); return done(); }
        if (intent === 'accept') { await merge(); return done(); }
        if (intent === 'discard') { return discard(); }
      };
    `);
    expect(found.map(i => i.intent)).toEqual(['accept', 'save', 'discard', '*']);
    const accept = found.find(i => i.intent === 'accept')!.text;
    expect(accept).toContain('live()');
    expect(accept).toContain('merge()');
    expect(found.find(i => i.intent === 'save')!.text).not.toContain('merge()');
  });

  it('keeps a value compared again inside its own block as one mark', () => {
    const found = intentsOf(`
      export const action = async ({ request }) => {
        const body = await request.json();
        if (body.intent === 'set-status' || body.intent === 'set-note') {
          const field = body.intent === 'set-status' ? 'status' : 'note';
          return update(field);
        }
        if (body.intent === 'delete') return remove();
      };
    `);
    expect(found.map(i => i.intent)).toEqual(['set-status', 'set-note', 'delete', '*']);
    expect(found.find(i => i.intent === 'set-note')!.text).toContain('update(field)');
  });

  it("ends the last intent's text with its block; what follows is the other values' path", () => {
    const found = intentsOf(`
      export const action = async ({ request }) => {
        const form = await request.formData();
        const intent = form.get('intent');
        if (intent === 'accept') { await merge(); return done(); }
        if (intent === 'discard') { await discard(); return done(); }
        const saved = await save(form);
        await recordSave(saved);
        return saved;
      };
    `);
    expect(found.map(i => i.intent)).toEqual(['accept', 'discard', '*']);
    const discard = found.find(i => i.intent === 'discard')!.text;
    expect(discard).toContain('discard()');
    expect(discard).not.toContain('recordSave');
    const rest = found.find(i => i.intent === '*')!.text;
    expect(rest).toContain('recordSave(saved)');
    expect(rest).not.toContain('discard()');
  });
});

describe('the route-loader reader', () => {
  const fixture = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), 'route-loaders-'));
    const routes = join(root, 'app', 'routes');
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(routes, name)), { recursive: true });
      writeFileSync(join(routes, name), body);
    }
    return routes;
  };
  const moduleFile = (routes: string, id: string) =>
    routeModules(routes).find(m => m.id === id)!.file;

  it("finds a module's own loader, and not a local named loader", () => {
    const routes = fixture({
      'a.own/route.tsx': `export const loader = async () => null;`,
      'a.local/route.tsx': `const loader = async () => null;\nexport default function A() {}`,
      'a.fn/route.tsx': `export async function loader() { return null; }`,
    });
    expect(loaderSource(moduleFile(routes, 'a.own'), routes)).toMatchObject({
      name: 'loader',
      routeId: 'a.own',
    });
    expect(loaderSource(moduleFile(routes, 'a.local'), routes)).toBeNull();
    expect(exportsLoader(moduleFile(routes, 'a.local'), routes)).toBe(false);
    expect(loaderSource(moduleFile(routes, 'a.fn'), routes)).toMatchObject({ routeId: 'a.fn' });
  });

  it('follows a re-export to another route, a renamed export and a star export', () => {
    const routes = fixture({
      'b.source/route.tsx': `export const loader = async () => null;`,
      'b.reexport/route.tsx': `export { loader, default } from '../b.source/route';`,
      'b.renamed/route.tsx': `export { staffLoader as loader } from './loader.server';`,
      'b.renamed/loader.server.ts': `export const staffLoader = async () => null;`,
      'b.star/route.tsx': `export * from './loader.server';`,
      'b.star/loader.server.ts': `export const loader = async () => null;`,
    });
    expect(loaderSource(moduleFile(routes, 'b.reexport'), routes)).toMatchObject({
      routeId: 'b.source',
    });
    expect(loaderSource(moduleFile(routes, 'b.renamed'), routes)).toMatchObject({
      name: 'staffLoader',
      routeId: null,
    });
    expect(loaderSource(moduleFile(routes, 'b.star'), routes)).toMatchObject({ name: 'loader' });
    for (const id of ['b.reexport', 'b.renamed', 'b.star']) {
      expect(exportsLoader(moduleFile(routes, id), routes), id).toBe(true);
    }
  });

  it('keeps reading actions as before, and tells an action from a loader', () => {
    const routes = fixture({
      'c.both/route.tsx': `export const loader = async () => 1;\nexport const action = async () => 2;`,
      'c.loaderOnly/route.tsx': `export const loader = async () => 1;`,
    });
    expect(exportsAction(moduleFile(routes, 'c.both'), routes)).toBe(true);
    expect(exportsAction(moduleFile(routes, 'c.loaderOnly'), routes)).toBe(false);
    expect(exportsName(moduleFile(routes, 'c.loaderOnly'), 'clientLoader', routes)).toBe(false);
    expect(actionSource(moduleFile(routes, 'c.loaderOnly'), 'action', routes)).toBeNull();
  });
});
