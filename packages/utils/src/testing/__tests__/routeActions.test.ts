/**
 * The route-action reader's comparison rules (the webapp's manifest test pins
 * the rest): a `typeof` check is not an intent, and an intent compared again
 * in a block of its own (a live path, then a git path) is read with the text
 * of both, while one compared again inside its own block stays one mark; the
 * last intent's text ends with the block it guards, the code after it being
 * the path for any other value.
 */
import { describe, expect, it } from 'vitest';

import { actionIntents, declarationText, stripComments } from '../routeActions.ts';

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
