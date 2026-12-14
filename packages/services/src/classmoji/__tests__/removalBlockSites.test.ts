/**
 * Every path that starts a `remove_user_from_organization` run for a STUDENT
 * writes the removal block first (`ltiBlock.writeBlockForRemoval`), in the
 * same request: otherwise an LMS launch could enrol the student again while
 * the run deletes their membership.
 *
 * Read from disk, comments left out: each place in the apps' and packages'
 * source (tests aside) that names the task by id, or starts it through its
 * export, must be listed in SITES. A `student` site must call
 * `writeBlockForRemoval(` in the same function, before the trigger. A new
 * trigger site fails until it is classified here, and an entry that no
 * longer matches one fails too. A check of the text, not of a run: the
 * route's and the tool's own tests pin the order on a run.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, stripComments } from '@classmoji/utils/testing/route-actions';

type Site = { kind: 'student' } | { kind: 'exempt'; reason: string };

/** File (from the repo root) → what its trigger of the task is. */
const SITES: Record<string, Site> = {
  'apps/webapp/app/routes/admin.$class.students/route.tsx': { kind: 'student' },
  'apps/mcp/src/tools/roster.ts': { kind: 'student' },
  // "Undo and remove" (the OWNER's LMS-link undo): the block in the undo's
  // transaction, then the run.
  'packages/services/src/classmoji/ltiPairing.service.ts': { kind: 'student' },
  'packages/services/src/classmoji/staff.service.ts': {
    kind: 'exempt',
    reason: 'staff removals only: `assertStaffRole` refuses STUDENT',
  },
  'packages/tasks/src/workflows/organization.ts': {
    kind: 'exempt',
    reason: 'the task itself (its id), not a trigger',
  },
};

const ROOTS = ['apps', 'packages'];
const SKIP_DIRS = new Set([
  'node_modules',
  'generated',
  'build',
  'dist',
  '.react-router',
  '__tests__',
  'tests',
  'ai-agent',
]);
const TASK_ID = /['"`]remove_user_from_organization['"`]/g;
const TASK_EXPORT =
  /\bremoveUserFromOrganizationTask\s*\.\s*(trigger|batchTrigger|triggerAndWait)\b/g;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

/** Each file whose code names the task, with the offsets where it does. */
function triggerSites(): Map<string, { text: string; at: number[] }> {
  const sites = new Map<string, { text: string; at: number[] }>();
  for (const root of ROOTS) {
    for (const file of sourceFiles(join(REPO_ROOT, root))) {
      const text = stripComments(readFileSync(file, 'utf8'));
      const at = [...text.matchAll(TASK_ID), ...text.matchAll(TASK_EXPORT)].map(m => m.index!);
      if (at.length > 0) sites.set(relative(REPO_ROOT, file), { text, at });
    }
  }
  return sites;
}

describe('removal block before every student removal run', () => {
  const sites = triggerSites();

  it('classifies every place that starts the run', () => {
    expect([...sites.keys()].sort()).toEqual(Object.keys(SITES).sort());
  });

  it.each(Object.entries(SITES).filter(([, site]) => site.kind === 'student'))(
    '%s writes the block in the same function, before the trigger',
    file => {
      const site = sites.get(file);
      expect(site).toBeDefined();
      for (const at of site!.at) {
        // The function the trigger is in: from the last `async` before it.
        const start = site!.text.lastIndexOf('async ', at);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(site!.text.slice(start, at)).toMatch(/\bwriteBlockForRemoval\s*\(/);
      }
    }
  );
});
