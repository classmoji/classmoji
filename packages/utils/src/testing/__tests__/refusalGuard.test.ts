import { describe, expect, it } from 'vitest';

import {
  enclosingFunctionStart,
  gateSites,
  isNameNotCall,
  opensFunctionBody,
} from '../refusalGuard.ts';

const GATES = /(?<![\w$.])(assertClassroomMutationAllowed)\s*\(/g;
const sites = (source: string) => gateSites(source, GATES, isNameNotCall);

describe('opensFunctionBody', () => {
  const at = (source: string) => opensFunctionBody(source, source.lastIndexOf('{'));

  it('reads arrows, functions and methods as function bodies', () => {
    expect(at('const f = async ({ request }) => {')).toBe(true);
    expect(at('export async function action(args) {')).toBe(true);
    expect(at('async function load(a): Promise<Response> {')).toBe(true);
    expect(at('const o = { run(x) {')).toBe(true);
  });

  it('reads control blocks and object literals as not', () => {
    expect(at('if (intent === "x") {')).toBe(false);
    expect(at('for (const a of b) {')).toBe(false);
    expect(at('} catch (error) {')).toBe(false);
    expect(at('try {')).toBe(false);
    expect(at('const row = {')).toBe(false);
  });
});

describe('enclosingFunctionStart', () => {
  it('finds the innermost function around a position, not a block inside it', () => {
    const source = 'const a = () => { if (x) { HERE } };';
    expect(enclosingFunctionStart(source, source.indexOf('HERE'))).toBe(source.indexOf('{'));
    expect(enclosingFunctionStart('HERE', 0)).toBe(0);
  });
});

describe('gateSites', () => {
  it('accepts a recorder before the gate in the same function, in an outer block too', () => {
    expect(
      sites(`
        export const action = async ({ request }) => {
          await recordMutationRefusal(request, caller, 'web:x');
          if (intent === 'a') {
            assertClassroomMutationAllowed({ status, role });
          }
        };
      `)
    ).toEqual([{ line: 5, recorded: true }]);
  });

  it('refuses a recorder that sits in another function', () => {
    expect(
      sites(`
        const first = async () => {
          await recordMutationRefusal(request, caller, 'web:x');
          assertClassroomMutationAllowed({ status, role });
        };
        const second = async () => {
          assertClassroomMutationAllowed({ status, role });
        };
      `)
    ).toEqual([
      { line: 4, recorded: true },
      { line: 7, recorded: false },
    ]);
  });

  it('needs a recorder since the previous gate of the same function', () => {
    expect(
      sites(`
        export const action = async () => {
          await recordMutationRefusal(request, caller, 'web:x');
          assertClassroomMutationAllowed({ status, role });
          assertClassroomMutationAllowed({ status, role });
        };
      `)
    ).toEqual([
      { line: 4, recorded: true },
      { line: 5, recorded: false },
    ]);
  });

  it('reads a returned call as a call', () => {
    expect(
      sites(`
        export const action = async () => {
          return assertClassroomMutationAllowed({ status, role });
        };
      `)
    ).toEqual([{ line: 3, recorded: false }]);
  });

  it('skips imports and declarations of the name', () => {
    expect(
      sites(`
        import { assertClassroomMutationAllowed } from 'x';
        export function assertClassroomMutationAllowed(input) {}
      `)
    ).toEqual([]);
  });
});
