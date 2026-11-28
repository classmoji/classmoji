/**
 * The checks of the action audit manifests (the webapp's
 * routes/__tests__/webActionAudit.manifest.test.ts, and the pages and slides
 * apps' tests/unit/actionAudit.manifest.spec.ts): whether the code of one
 * (route, intent), as `./routeActions.ts` reads it, reaches the writer its
 * manifest entry names. Each entry has one class:
 *
 *   service:<object.fn> — a shared service writes the row because the route
 *                         passes an actor (`auditActor(…)`; a service in
 *                         `ownActor` takes the caller in its own shape). The
 *                         intent calls the service and writes no row itself.
 *   route:<tool>        — the route writes the row itself, through the app's
 *                         funnel, and names its tool.
 *   both:<fn>|<tool>    — a service row and a route row, on separate paths
 *                         or for separate facts (a live editor's accept writes
 *                         its own row, the git editor's is the service's; an
 *                         upload's file is the service's, the cover it sets
 *                         the route's): the intent calls the service with an
 *                         actor, and writes a row naming the tool.
 *   task:<task id>      — a background run writes it, for the actor its
 *                         payload carries (`auditActor(…)`).
 *   exempt:<reason>     — writes no row, for the reason given.
 *
 * The checks read the intent's own code (the local functions it calls, the
 * code the action runs before its intents, and a helper file the manifest
 * names), comments left out: a check of the text, not of a run. A local
 * wrapper or actor counts only where the intent calls or uses it.
 *
 * Test support only, like `./routeActions.ts`.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { REPO_ROOT, type WebActionIntent, declarationText, stripComments } from './routeActions.ts';

export type ActionAuditEntry =
  | `service:${string}`
  | `route:${string}`
  | `both:${string}`
  | `task:${string}`
  | `exempt:${string}`;

/** The classes an entry may have, for a manifest's own "known class" check. */
export const ENTRY_CLASS = /^(service|route|both|task|exempt):\S/;

export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** An actor built for a service: `auditActor(…)`. */
export const AUDIT_ACTOR = /(?<![\w$])auditActor\s*\(/;

/**
 * A call of the service function `object.fn` as written: in full
 * (`ClassmojiService.module.create(`), or by its method when the object is
 * held under another name (`const lifecycle = ClassmojiService.classroomLifecycle`).
 */
export const callsService = (text: string, fn: string) => {
  const [object, method] = fn.includes('.') ? fn.split('.') : [null, fn];
  if (new RegExp(`(?<![\\w$])${escapeRegExp(fn)}\\s*\\(`).test(text)) return true;
  return (
    object !== null &&
    new RegExp(`\\.${escapeRegExp(method)}\\s*\\(`).test(text) &&
    new RegExp(`\\b${escapeRegExp(object)}\\b`).test(text)
  );
};

/**
 * The names of the consts and functions declared in `text` whose own code
 * matches `pattern` (a `const audit = (…) => addClassroomAuditLog(…)` wrapper,
 * a `const actor = await auditActor(…)`).
 */
export const localWriters = (text: string, pattern: RegExp): string[] =>
  [
    ...new Set(
      [
        ...text.matchAll(
          /(?:^|\n)\s*(?:const|let|function|async\s+function)\s+([A-Za-z_$][\w$]*)/g
        ),
      ].map(m => m[1])
    ),
  ].filter(name => {
    try {
      const declared = declarationText(text, name);
      // The function an action hands its whole request to holds every
      // intent: it is the intents' code, not a writer of one of them.
      return pattern.test(declared) && !/\b(?:intent|_action)\s*===/.test(declared);
    } catch {
      return false;
    }
  });

/** `text` without the declarations of `names` (as `text` declares them). */
export const withoutDeclarations = (text: string, names: string[]) => {
  let out = text;
  for (const name of names) {
    try {
      out = out.split(declarationText(out, name)).join('');
    } catch {
      // Not declared in a form this reader follows: left as it is.
    }
  }
  return out;
};

/** Whether `text` declares `name` itself (a `const`, `let` or function). */
export const declaresName = (text: string, name: string) =>
  new RegExp(`(?:^|[\\s;{(])(?:const|let|var|function)\\s+${escapeRegExp(name)}\\b`).test(text);

/**
 * Whether an intent's `text` reaches `pattern`: directly, or through a writer
 * it calls (`audit(…)`) or, for a value (`asValue`: the actor), one it uses
 * (`actor`). A writer counts only where it is used: one the intent declares
 * itself, or one declared in the code before the dispatch (`shared`) that the
 * intent does not redeclare (a `const actor = null` of its own hides the
 * shared one). A writer's declaration never satisfies the check by itself.
 */
export const reaches = (text: string, shared: string, pattern: RegExp, asValue = false) => {
  // The declaration the intent's text starts with is the intent itself (an
  // action with no dispatch, or a shorthand key's function), not a writer.
  const own = localWriters(text, pattern).filter(
    name => !text.trimStart().startsWith(declarationText(text, name).trimStart())
  );
  const bare = withoutDeclarations(text, own);
  if (pattern.test(bare)) return true;
  const used = (name: string) =>
    new RegExp(
      asValue ? `\\b${escapeRegExp(name)}\\b` : `(?<![\\w$.])${escapeRegExp(name)}\\s*\\(`
    ).test(bare);
  if (own.some(used)) return true;
  return localWriters(shared, pattern).some(name => used(name) && !declaresName(bare, name));
};

/** `task(` exports of packages/tasks, by export name: the id each one has. */
export const taskIds = (repoRoot = REPO_ROOT): Map<string, string> => {
  const ids = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.ts$/.test(entry.name)) {
        const text = readFileSync(path, 'utf8');
        for (const m of text.matchAll(
          /export\s+const\s+(\w+)\s*=\s*(?:schemaTask|task)\s*\(\s*\{\s*id:\s*['"]([^'"]+)['"]/g
        )) {
          ids.set(m[1], m[2]);
        }
      }
    }
  };
  walk(resolve(repoRoot, 'packages/tasks/src'));
  return ids;
};

/** Whether `text` starts the run `id`: by its id, or through the task export that has it. */
export const startsTask = (text: string, id: string, ids: Map<string, string>) => {
  if (!/\b(?:trigger|batchTrigger|triggerAndWait|batchTriggerAndWait)\s*\(/.test(text)) {
    return false;
  }
  if (new RegExp(`['"\`]${escapeRegExp(id)}['"\`]`).test(text)) return true;
  return [...ids].some(
    ([name, taskId]) =>
      taskId === id &&
      new RegExp(`\\b${escapeRegExp(name)}\\s*\\.\\s*(?:batchTrigger|trigger)\\w*\\s*\\(`).test(
        text
      )
  );
};

/**
 * Whether `text` names the tool `tool`: as written (`'web:x.y'`), through a
 * constant of `file` (the text of the file `text` is from) that holds it
 * (`QUIZ_LATE_WAIVER_TOOL`), or as a template whose `${…}` is the intent
 * itself (`web:slides.${field}`).
 */
export const toolIn = (text: string, file: string, tool: string, intentName: string) => {
  if (new RegExp(`['"\`]${escapeRegExp(tool)}['"\`]`).test(text)) return true;
  const constants = [
    ...file.matchAll(
      new RegExp(
        `(?:^|\\n)\\s*(?:export\\s+)?const\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*['"]${escapeRegExp(tool)}['"]`,
        'g'
      )
    ),
  ].map(m => m[1]);
  if (constants.some(name => new RegExp(`(?<![\\w$.])${escapeRegExp(name)}\\b`).test(text))) {
    return true;
  }
  return [...text.matchAll(/`([^`]*)`/g)].some(
    m => m[1].includes('${') && m[1].replace(/\$\{[^}]*\}/g, intentName) === tool
  );
};

/**
 * Whether an intent names the tool `tool`: in its own code, or through a
 * function of its helper file (`helper`, its text) that it calls and whose own
 * declaration names it (`calendarCreateAudit(…)`), never by the helper file
 * holding it somewhere.
 */
export const namesTool = (
  intent: WebActionIntent,
  helper: string,
  tool: string,
  repoRoot = REPO_ROOT
) => {
  const file = stripComments(readFileSync(resolve(repoRoot, intent.file), 'utf8'));
  if (toolIn(intent.text, file, tool, intent.intent)) return true;
  if (!helper) return false;
  const declared = [
    ...new Set(
      [
        ...helper.matchAll(
          /(?:^|\n)\s*(?:export\s+)?(?:const|let|function|async\s+function)\s+([A-Za-z_$][\w$]*)/g
        ),
      ].map(m => m[1])
    ),
  ];
  return declared.some(name => {
    if (!new RegExp(`(?<![\\w$.])${escapeRegExp(name)}\\s*\\(`).test(intent.text)) return false;
    try {
      return toolIn(declarationText(helper, name), helper, tool, intent.intent);
    } catch {
      return false;
    }
  });
};

/** How one app's manifest reads its entries. */
export interface ActionAuditConfig {
  /** A call of the app's audit funnel (the route writing its own row). */
  funnel: RegExp;
  /** An actor built for a service; `auditActor(…)` unless the app says otherwise. */
  actor?: RegExp;
  /** Services that take the caller in their own shape rather than an actor. */
  ownActor?: ReadonlySet<string>;
  /** Runs whose payload names the person in its own shape rather than an actor. */
  ownActorTasks?: ReadonlySet<string>;
  repoRoot?: string;
}

/** The manifest checks for one app: `problemsFor(intent, entry, helper)`. */
export function createActionAuditChecker(config: ActionAuditConfig) {
  const funnel = config.funnel;
  const actor = config.actor ?? AUDIT_ACTOR;
  const ownActor = config.ownActor ?? new Set<string>();
  const ownActorTasks = config.ownActorTasks ?? new Set<string>();
  const repoRoot = config.repoRoot ?? REPO_ROOT;
  let ids: Map<string, string> | null = null;
  const tasks = () => (ids ??= taskIds(repoRoot));

  /**
   * What is wrong with one intent's code for its entry: [] when it reaches
   * the writer the entry names. `helper` is the text of a helper file the
   * manifest names for the intent.
   */
  function problemsFor(intent: WebActionIntent, entry: ActionAuditEntry, helper = ''): string[] {
    const key = `${intent.routeId}#${intent.intent}`;
    const problems: string[] = [];
    const [kind, ...rest] = entry.split(':');
    const name = rest.join(':');
    const text = `${intent.text}\n${helper}`;
    const writesRow = reaches(intent.text, intent.shared, funnel);
    const service = (fn: string) => {
      if (!callsService(text, fn)) problems.push(`${key}: should call ${fn}`);
      if (!ownActor.has(fn) && !reaches(text, intent.shared, actor, true)) {
        problems.push(`${key}: should pass auditActor(…) to ${fn}`);
      }
    };
    const route = (tool: string) => {
      if (!reaches(text, intent.shared, funnel)) {
        problems.push(`${key}: should write its row through the audit funnel`);
      }
      if (!namesTool(intent, helper, tool, repoRoot)) {
        problems.push(`${key}: should name its tool '${tool}'`);
      }
    };
    if (kind === 'service') {
      service(name);
      if (writesRow) problems.push(`${key}: ${name} writes the row; the route writes one too`);
    } else if (kind === 'route') {
      route(name);
    } else if (kind === 'both') {
      const [fn, tool] = name.split('|');
      if (!fn || !tool) problems.push(`${key}: a both: entry names <service>|<tool>`);
      else {
        service(fn);
        route(tool);
      }
    } else if (kind === 'task') {
      if (!startsTask(text, name, tasks())) problems.push(`${key}: should start the ${name} run`);
      if (!ownActorTasks.has(name) && !reaches(text, intent.shared, actor, true)) {
        problems.push(`${key}: should hand the ${name} run its auditActor(…)`);
      }
    } else if (kind === 'exempt') {
      if (writesRow || reaches(intent.text, intent.shared, actor, true)) {
        problems.push(`${key}: is exempt but records a row`);
      }
    } else {
      problems.push(`${key}: unknown class ${kind}`);
    }
    return problems;
  }

  return { problemsFor };
}
