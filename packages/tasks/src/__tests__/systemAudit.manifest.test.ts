/**
 * Every Trigger.dev task and every hook-station event is classified for the
 * audit log, so a new one cannot ship without someone deciding who writes the
 * rows of the changes it makes (AGENTS.md, "Writing audit rows").
 *
 * Tasks are read from disk: every `task({`, `schemaTask({` and
 * `schedules.task({` in `src/workflows` (the directory Trigger.dev loads),
 * comments left out, with its `id` resolved (a literal, or a constant of its
 * own file or of the module it imports it from). The chat agents of the
 * private submodule are listed by id only (`PRIVATE_AGENT_TASKS`): the
 * submodule may be empty, and this repository does not read its code.
 *
 *   system  — the run writes system rows (`recordSystem`: no person acted),
 *             through `writer`, a call its code reaches (its own `run`, and
 *             the functions of its own file that it calls, two levels down).
 *             A writer other than `recordSystem` itself is declared in
 *             `writerIn`, whose text calls `recordSystem`, or calls `via`'s
 *             writer, declared in `via`'s file, whose text calls it. The
 *             run's code names the row's source (its task id's constant or
 *             literal, outside its `id:`), unless `source: 'payload'` (its
 *             starters hand it one: see `task`).
 *   either  — one row per change, for a person or as the system, never
 *             both: the run reaches `person` (the payload's actor through
 *             `parseAuditActor`, or a service that writes the person's row,
 *             declared in `personIn`) and `writer` as for `system`, and names
 *             its own source.
 *   actor   — the run records for the person its payload names
 *             (`parseAuditActor`), never as the system.
 *   service — a service it calls (`fn`, as the code calls it) writes the row
 *             for the person who acted; `fnIn` declares it.
 *   task    — the run writes nothing itself: it hands the change to task
 *             `task` (which must be `system`), with its own source.
 *   exempt  — writes no audit row, for the reason given.
 *
 * Hook-station events are read from its route files: the handler map keys
 * of routes/github.ts (and `push`), the events routes/gitlab.ts compares
 * `x-gitlab-event` with, the handler map keys of routes/stripe.ts, and the
 * single-purpose routes. Hook-station writes no audit row itself: each event
 * either triggers tasks (all classified above, and every trigger its handler
 * reaches is listed) or is exempt. The one row it saves itself is an email's
 * delivery state on a form link (`resend`), never a classroom's coursework,
 * roster or content.
 *
 * A check of the text, not of a run; the rows themselves are pinned by the
 * tasks' and services' own tests.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, matchingClose, stripComments } from '@classmoji/utils/testing/route-actions';

interface Writer {
  writer: string;
  writerIn?: string;
  /** The writer `writerIn`'s text calls, when it does not call `recordSystem` itself. */
  via?: { writer: string; writerIn: string };
}

type TaskEntry =
  | ({ kind: 'system'; source?: 'payload' } & Writer)
  | ({ kind: 'either'; person: string; personIn?: string } & Writer)
  | { kind: 'actor' }
  | { kind: 'service'; fn: string; fnIn: string }
  | { kind: 'task'; task: string }
  | { kind: 'exempt'; reason: string };

const SERVICES = 'packages/services/src/classmoji';

const system = (writer = 'recordSystem', writerIn?: string, via?: Writer['via']): TaskEntry =>
  writerIn
    ? { kind: 'system', writer, writerIn, ...(via ? { via } : {}) }
    : { kind: 'system', writer };
const exempt = (reason: string): TaskEntry => ({ kind: 'exempt', reason });

const STARTED_BY_A_PERSON =
  'started by a person (publish, sync, import, a join, a staff action): the request that started it writes the row';
const DERIVED =
  'rebuilds derived data (an index, a cache, a thumbnail, analytics) from content already recorded';

const TASKS: Record<string, TaskEntry> = {
  // ── Webhooks: no person in Classmoji acting ──
  // A row per submission whose time the push FIRST set (with `late`); a push
  // that only moves an existing, ungraded submission's time writes none.
  'webhook-git_repo_push_handler': system('recordPush', `${SERVICES}/gitRepoAssignment.service.ts`),
  'webhook-git_repo_assignment_closed_handler': {
    kind: 'task',
    task: 'update_git_repo_assignment',
  },
  'webhook-git_repo_assignment_reopened_handler': {
    kind: 'task',
    task: 'update_git_repo_assignment',
  },
  'webhook-git_repo_assignment_deleted_handler': system(
    'deleteForDeletedIssue',
    `${SERVICES}/gitRepoAssignment.service.ts`
  ),
  update_git_repo_assignment: {
    kind: 'system',
    writer: 'recordIssueSubmissionState',
    writerIn: `${SERVICES}/gitRepoAssignment.service.ts`,
    source: 'payload',
  },
  'webhook-member_added_handler': system(
    'acceptPendingInvite',
    `${SERVICES}/classroomMembership.service.ts`
  ),
  'webhook-new_installation_handler': system(
    'recordInstallationChange',
    `${SERVICES}/gitOrganization.service.ts`
  ),
  'webhook-app_uninstalled_handler': system(
    'recordInstallationChange',
    `${SERVICES}/gitOrganization.service.ts`
  ),
  'webhook-app_suspended_handler': system(
    'recordInstallationChange',
    `${SERVICES}/gitOrganization.service.ts`
  ),
  'webhook-app_unsuspended_handler': system(
    'recordInstallationChange',
    `${SERVICES}/gitOrganization.service.ts`
  ),
  'collab-external': system(),
  ingest_autograde_result: exempt(
    'advisory results only, never a grade: each ingest is its own autograding_results row (repo, commit, run, time)'
  ),

  // ── Scheduled jobs and operator runs ──
  daily_git_repo_assignments_release: system(
    'ReleaseAudit',
    'packages/tasks/src/helpers/systemAudit.ts'
  ),
  // As the push webhook: a row per submission whose time a polled push first set.
  'gitlab-poll-pushes': system('recordPush', `${SERVICES}/gitRepoAssignment.service.ts`),
  'git-org-installation-repair': system(
    'recordInstallationRepair',
    `${SERVICES}/gitOrganization.service.ts`
  ),
  'media-video-process': system(),
  'media-video-reaper': system(),
  'html-block-convert': system(),
  'collab-sweeper': exempt(
    'housekeeping of the live-editing store (rows of deleted docs, clean rows marked to reseed): no document changes'
  ),
  'example-classroom-cleanup': exempt(
    'deletes whole sandbox classrooms, with their audit rows; each deletion writes a platform_audit_logs row'
  ),
  'cleanup-expired-notifications': exempt('deletes notices past their expiry'),
  'gitlab-repair-webhooks-nightly': exempt('rewrites webhooks on Gitlab only'),
  'reconcile-custom-domain-certs': exempt(
    'certificates at the host only; no classroom row changes'
  ),
  'db-backup': exempt('a database dump; changes nothing'),
  'sync-instructor-contacts': exempt('the mailing list at the email provider only'),
  'content-assets-sweep': exempt(DERIVED),
  'content-index-reconcile': exempt(DERIVED),
  'content-index-backfill': exempt(DERIVED),
  'docs-index-reconcile': exempt('the platform docs search index: no classroom'),
  'docs-index-backfill': exempt('the platform docs search index: no classroom'),
  'autograde-reprovision-all': exempt(
    'operator rollout: commits the autograding workflow (the Classmoji bot, never a submission) to repos'
  ),
  'cloudinary-migrate': system(),

  // ── Runs whose rows are written for the person who acted ──
  'content-checkpoint': {
    kind: 'either',
    person: 'audit.record',
    personIn: `${SERVICES}/audit.service.ts`,
    writer: 'recordSystem',
  },
  assign_tokens_to_student: { kind: 'actor' },
  remove_user_from_organization: { kind: 'actor' },
  move_grader_slot: { kind: 'actor' },
  request_regrade: { kind: 'actor' },
  update_regrade_request: {
    kind: 'service',
    fn: 'regradeRequest.resolveRepo',
    fnIn: `${SERVICES}/regradeRequest.service.ts`,
  },
  activate_membership: {
    kind: 'either',
    person: 'parseAuditActor',
    writer: 'acceptPendingInvite',
    writerIn: `${SERVICES}/classroomMembership.service.ts`,
  },
  'team-set-apply': exempt("the team set's create is recorded where a person asked for it"),
  'team-set-solve': exempt('started by a person whose request is recorded; stores the run result'),
  'media-place-staged': exempt("an agent upload's own rows record it (its start and its finish)"),
  'media-import-url': exempt("an agent upload's own rows record it (its start and its finish)"),
  'page-import-convert': exempt('converts text for its caller; no database'),
  dispatch_autograde_workflow: exempt(STARTED_BY_A_PERSON),
  'gh-commit_autograde_workflow': exempt(STARTED_BY_A_PERSON),
  // How the job ended (IMPORT_JOB / UPDATE, `import_finished`), once per
  // attempt, in the classroom imported into: for the person whose actor the
  // payload carries, else as the system. The phases write nothing.
  'classroom-import': { kind: 'either', person: 'parseAuditActor', writer: 'recordSystem' },
  'import-content-repo': exempt(STARTED_BY_A_PERSON),
  'import-templates': exempt(STARTED_BY_A_PERSON),
  'import-lexicon': exempt(STARTED_BY_A_PERSON),
  'import-content': exempt(STARTED_BY_A_PERSON),
  'import-media': exempt(STARTED_BY_A_PERSON),
  'import-modules': exempt(STARTED_BY_A_PERSON),
  'import-links': exempt(STARTED_BY_A_PERSON),
  // An installation id its check repairs (the run's other changes are the
  // person's request, or the release job's row).
  create_git_repos: system(
    'ensureGitInstallation',
    'packages/tasks/src/helpers/gitInstallation.ts',
    { writer: 'recordInstallationRepair', writerIn: `${SERVICES}/gitOrganization.service.ts` }
  ),
  // A submission time it sets from a repo's history (as below).
  'gh-create_git_repo': system(
    'addAssignmentToRepo',
    'packages/tasks/src/workflows/gitRepoAssignment.ts',
    { writer: 'recordExistingPush', writerIn: `${SERVICES}/gitRepoAssignment.service.ts` }
  ),
  'gh-add_collaborator_to_repo': exempt(STARTED_BY_A_PERSON),
  update_git_repo: exempt(STARTED_BY_A_PERSON),
  'gh-create_project_for_repo': exempt(STARTED_BY_A_PERSON),
  'gh-create_projects_for_repository': exempt(STARTED_BY_A_PERSON),
  // A submission time it sets from a repo's history: the student's latest
  // push, when the repo already held work (the run's other changes are the
  // person's request, or the release job's row).
  'gh-create_git_repo_assignment': system(
    'recordExistingPush',
    `${SERVICES}/gitRepoAssignment.service.ts`
  ),
  add_grader_to_git_repo_assignment: exempt(
    "the bulk grader assignment's own row (gitRepoAssignmentGrader.assignGradersToAssignment)"
  ),
  'gitlab-repair-webhooks': exempt(`${STARTED_BY_A_PERSON}; rewrites webhooks on Gitlab only`),
  'content-assets-sync': exempt(DERIVED),
  'deck-thumbnail-render': exempt(DERIVED),
  calculate_repo_contributions: exempt(DERIVED),
  'refresh-repo-analytics': exempt(DERIVED),
  'refresh-repo-analytics-repo': exempt(DERIVED),
  // A score it posted to an LMS line item (LTI_GRADE / UPDATE, the student's id).
  'lti-grade-sync': system('syncGradePair', `${SERVICES}/ltiPassback.service.ts`),
  'lti-grade-sync-fanout': exempt(
    'changes nothing: it queues lti-grade-sync runs in batches, and each writes its own rows'
  ),
  'lti-grade-deadline-sync': exempt(
    'records nothing itself: it marks the deadline it handled on each grade target (bookkeeping, like the target) and queues lti-grade-sync runs, each of which writes the row of a score it posts'
  ),
  'lti-grade-reconcile': exempt(
    'changes nothing: it queues lti-grade-sync runs where a grade target’s score differs from the last one sent, and each writes the row of a score it posts'
  ),
  // A course sync that changed the roster, columns or column targets (LTI_ROSTER / UPDATE, the link's id, counts only).
  'lti-course-sync': system('syncCourseLink', `${SERVICES}/ltiGradebook.service.ts`),
  'lti-roster-daily': exempt(
    'queues lti-course-sync runs, each of which writes its own row, and clears the LMS emails kept on rosters of links that no longer sync (a copy of LMS data no pull can refresh there, never a classroom’s coursework, roster or grades)'
  ),
  send_email: exempt('sends email; marks its own delivery state'),
  send_batch_email: exempt('sends email; marks its own delivery state'),
  quiz_regrade_resolved: exempt('sends the resolution email; the resolution is recorded'),
};

/** The private chat agents' tasks: a person's turn; the services they call record for that person. */
const PRIVATE_AGENT_TASKS: Record<string, TaskEntry> = {
  'quiz-attempt': exempt("a student's quiz turn: its grading is recorded by the services it calls"),
  'ask-moji': exempt("a person's question: its reads are recorded by the MCP tools it calls"),
};

type EventEntry = { kind: 'tasks'; tasks: string[] } | { kind: 'exempt'; reason: string };

const EVENTS: Record<string, EventEntry> = {
  'github:push': {
    kind: 'tasks',
    tasks: ['webhook-git_repo_push_handler', 'content-assets-sync', 'collab-external'],
  },
  'github:issues.closed': { kind: 'tasks', tasks: ['webhook-git_repo_assignment_closed_handler'] },
  'github:issues.reopened': {
    kind: 'tasks',
    tasks: ['webhook-git_repo_assignment_reopened_handler'],
  },
  'github:issues.deleted': {
    kind: 'tasks',
    tasks: ['webhook-git_repo_assignment_deleted_handler'],
  },
  'github:organization.member_added': { kind: 'tasks', tasks: ['webhook-member_added_handler'] },
  'github:installation.created': { kind: 'tasks', tasks: ['webhook-new_installation_handler'] },
  'github:installation.deleted': { kind: 'tasks', tasks: ['webhook-app_uninstalled_handler'] },
  'github:installation.suspend': { kind: 'tasks', tasks: ['webhook-app_suspended_handler'] },
  'github:installation.unsuspend': { kind: 'tasks', tasks: ['webhook-app_unsuspended_handler'] },
  'gitlab:Push Hook': {
    kind: 'tasks',
    tasks: ['webhook-git_repo_push_handler', 'content-assets-sync'],
  },
  'gitlab:Issue Hook': {
    kind: 'tasks',
    tasks: [
      'webhook-git_repo_assignment_closed_handler',
      'webhook-git_repo_assignment_reopened_handler',
    ],
  },
  'autograde:/autograde': { kind: 'tasks', tasks: ['ingest_autograde_result'] },
  'stripe:customer.subscription.created': {
    kind: 'exempt',
    reason: "a user's own subscription, recorded in its billing events: no classroom",
  },
  'stripe:customer.subscription.updated': {
    kind: 'exempt',
    reason: "a user's own subscription, recorded in its billing events: no classroom",
  },
  'stripe:customer.subscription.deleted': {
    kind: 'exempt',
    reason: "a user's own subscription, recorded in its billing events: no classroom",
  },
  'resend:/resend': {
    kind: 'exempt',
    reason: "an email's delivery state on its form link; no classroom data",
  },
};

// ─── Reading the tasks ──────────────────────────────────────────────────────

const TASKS_DIR = resolve(REPO_ROOT, 'packages/tasks/src');
const WORKFLOWS = join(TASKS_DIR, 'workflows');
const HOOK_ROUTES = resolve(REPO_ROOT, 'apps/hook-station/src/routes');

const read = (file: string) => stripComments(readFileSync(file, 'utf8'));

interface FoundTask {
  id: string;
  file: string;
  source: string;
  /** The `task({ … })` config, comment-free. */
  block: string;
  /** The identifier or literal its `id:` is written as. */
  idExpr: string;
  /** The exported name the task is bound to, when it is one. */
  exportName: string | null;
}

/** `export const NAME = 'value'` in `source`, or null. */
const constValue = (source: string, name: string): string | null =>
  new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?const\\s+${name}\\s*(?::[^=]+)?=\\s*'([^']+)'`).exec(
    source
  )?.[1] ?? null;

/** The file an import specifier names, for this repo's packages. */
function resolveImport(fromFile: string, spec: string): string | null {
  if (spec.startsWith('.')) {
    const base = resolve(fromFile, '..', spec);
    return existsSync(base) ? base : existsSync(`${base}.ts`) ? `${base}.ts` : null;
  }
  const match = /^@classmoji\/([^/]+)(?:\/(.+))?$/.exec(spec);
  if (!match) return null;
  const dir = ['packages', 'apps']
    .map(root => resolve(REPO_ROOT, root, match[1]))
    .find(candidate => existsSync(join(candidate, 'package.json')));
  if (!dir) return null;
  const exports = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).exports ?? {};
  const target = exports[match[2] ? `./${match[2]}` : '.'];
  return typeof target === 'string' ? resolve(dir, target) : null;
}

/** The value of identifier `name` in `file`: its own constant, or the one it imports. */
function resolveIdentifier(file: string, source: string, name: string): string | null {
  const own = constValue(source, name);
  if (own) return own;
  const imported = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*'([^']+)'`, 'g');
  for (const [, names, spec] of source.matchAll(imported)) {
    if (!names.split(',').some(n => n.trim() === name)) continue;
    const target = resolveImport(file, spec);
    if (target) return constValue(read(target), name);
  }
  return null;
}

function findTasks(): FoundTask[] {
  const found: FoundTask[] = [];
  const files = readdirSync(WORKFLOWS)
    .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map(f => join(WORKFLOWS, f));
  for (const file of files) {
    const source = read(file);
    const opener = /(?:^|[^.\w])(schemaTask|schedules\.task|task)\(\{/g;
    for (const match of source.matchAll(opener)) {
      const open = (match.index ?? 0) + match[0].length - 1;
      const block = source.slice(open, matchingClose(source, open));
      const idMatch = /\bid:\s*([^,\n}]+)/.exec(block);
      if (!idMatch) throw new Error(`${file}: a task with no id`);
      const idExpr = idMatch[1].trim();
      const literal = /^'([^']+)'$/.exec(idExpr)?.[1];
      const id = literal ?? resolveIdentifier(file, source, idExpr);
      if (!id) throw new Error(`${file}: cannot resolve task id ${idExpr}`);
      const before = source.slice(0, match.index ?? 0);
      const exportName = /export\s+const\s+([\w$]+)\s*=\s*$/.exec(before)?.[1] ?? null;
      found.push({ id, file, source, block, idExpr, exportName });
    }
  }
  return found;
}

const tasks = findTasks();
const byId = new Map(tasks.map(task => [task.id, task]));

/**
 * The text of the top-level declaration of `name` in `source` (a function,
 * a const or a class): from its line to the next line that closes at column
 * 0, so a return type holding braces is read as part of it.
 */
function topLevelDeclaration(source: string, name: string): string | null {
  const start = new RegExp(
    `\\n(?:export )?(?:async )?(?:function ${name}\\b|const ${name}\\s*[=:]|class ${name}\\b)`
  ).exec(source);
  if (!start) return null;
  const rest = source.slice(start.index + 1);
  // The line that closes it at column 0, or the blank line before the next
  // top-level statement (a one-expression const), whichever comes first.
  const ends = [rest.search(/\n[})];?\n/), rest.search(/\n\n(?=\S)/)].filter(i => i !== -1);
  return ends.length === 0 ? rest : rest.slice(0, Math.min(...ends));
}

/**
 * `start` with the top-level declarations of `source` it names (a call, or a
 * function passed on: `makeDeps = realDeps`), three levels down, each once:
 * a run that hands its payload to a function of its file, which builds its
 * live dependencies in another, is read whole.
 */
function withLocalCallees(source: string, start: string): string {
  let text = start;
  const seen = new Set<string>();
  for (let depth = 0; depth < 3; depth++) {
    const called = [...text.matchAll(/(?:^|[^.\w$'])([A-Za-z_$][\w$]*)\b/g)].map(m => m[1]);
    for (const name of called) {
      if (seen.has(name)) continue;
      seen.add(name);
      const declaration = topLevelDeclaration(source, name);
      if (declaration) text += `\n${declaration}`;
    }
  }
  return text;
}

/** The task's config with the functions of its file it calls, three levels down. */
const reach = (task: FoundTask) => withLocalCallees(task.source, task.block);

/** The text outside the config's own `id:` property and the constant's declaration. */
const withoutId = (task: FoundTask, text: string) => {
  const name = task.idExpr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(`\\bid:\\s*${name}`), '')
    .replace(new RegExp(`(?:export\\s+)?const\\s+${name}\\b[^\\n]*`, 'g'), '');
};

/** Whether `text` names the task's source: its id's constant or literal. */
const namesSource = (task: FoundTask, text: string) => {
  const rest = withoutId(task, text);
  return rest.includes(task.idExpr) || rest.includes(`'${task.id}'`);
};

const calls = (text: string, fn: string) =>
  new RegExp(`(?:^|[^\\w$])${fn.replace(/\./g, '\\.')}\\s*\\(`).test(text);

const declares = (source: string, name: string) =>
  new RegExp(`(?:function|const|class)\\s+${name}\\b`).test(source);

/** `text` reaches the entry's writer, which writes `recordSystem` rows (directly or via its own writer). */
function expectWriter(id: string, text: string, entry: Writer): void {
  expect(calls(text, entry.writer), `${id} must reach ${entry.writer}`).toBe(true);
  if (entry.writer === 'recordSystem') return;
  const writerSource = read(resolve(REPO_ROOT, entry.writerIn ?? ''));
  expect(declares(writerSource, entry.writer), `${entry.writerIn}`).toBe(true);
  if (!entry.via) {
    expect(calls(writerSource, 'recordSystem'), `${entry.writerIn}`).toBe(true);
    return;
  }
  expect(calls(writerSource, entry.via.writer), `${entry.writerIn} → ${entry.via.writer}`).toBe(
    true
  );
  const viaSource = read(resolve(REPO_ROOT, entry.via.writerIn));
  expect(declares(viaSource, entry.via.writer), `${entry.via.writerIn}`).toBe(true);
  expect(calls(viaSource, 'recordSystem'), `${entry.via.writerIn}`).toBe(true);
}

describe('Trigger.dev tasks: who writes the audit rows of their changes', () => {
  it('reads every task of src/workflows, each id once', () => {
    expect(tasks.length).toBeGreaterThan(60);
    const ids = tasks.map(task => task.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('classifies every task, and names none that does not exist', () => {
    const unclassified = tasks.map(task => task.id).filter(id => !(id in TASKS));
    expect(unclassified, 'classify these tasks in TASKS').toEqual([]);
    const unknown = Object.keys(TASKS).filter(id => !byId.has(id));
    expect(unknown, 'these TASKS entries name no task').toEqual([]);
  });

  it('lists the private agents by id', () => {
    expect(existsSync(join(TASKS_DIR, 'private-agents/index.js'))).toBe(true);
    for (const id of Object.keys(PRIVATE_AGENT_TASKS)) expect(byId.has(id)).toBe(false);
  });

  for (const [id, entry] of Object.entries(TASKS)) {
    it(`${id}: ${entry.kind}`, () => {
      const task = byId.get(id);
      if (!task) return; // reported above
      const text = reach(task);
      const writesSystem = calls(text, 'recordSystem');
      switch (entry.kind) {
        case 'system': {
          expectWriter(id, text, entry);
          if (entry.source !== 'payload') {
            expect(namesSource(task, text), `${id} must pass its own source`).toBe(true);
          }
          expect(calls(text, 'parseAuditActor'), `${id} is a system run`).toBe(false);
          break;
        }
        case 'either': {
          expect(calls(text, entry.person), `${id} must reach ${entry.person}`).toBe(true);
          if (entry.personIn) {
            const name = entry.person.split('.').at(-1) ?? entry.person;
            expect(declares(read(resolve(REPO_ROOT, entry.personIn)), name)).toBe(true);
          }
          expectWriter(id, text, entry);
          expect(namesSource(task, text), `${id} must pass its own source`).toBe(true);
          break;
        }
        case 'actor':
          expect(calls(text, 'parseAuditActor'), `${id} must read its payload actor`).toBe(true);
          expect(writesSystem, `${id} records for a person, never as the system`).toBe(false);
          break;
        case 'service': {
          expect(calls(text, entry.fn), `${id} must call ${entry.fn}`).toBe(true);
          const name = entry.fn.split('.').at(-1) ?? entry.fn;
          expect(declares(read(resolve(REPO_ROOT, entry.fnIn)), name)).toBe(true);
          expect(writesSystem, `${id} records for a person, never as the system`).toBe(false);
          break;
        }
        case 'task': {
          const target = byId.get(entry.task);
          expect(target, `${entry.task} exists`).toBeDefined();
          expect(TASKS[entry.task]?.kind).toBe('system');
          const handle = target?.exportName;
          const triggers =
            (handle && calls(text, `${handle}.trigger`)) || text.includes(`'${entry.task}'`);
          expect(triggers, `${id} must hand its change to ${entry.task}`).toBe(true);
          expect(namesSource(task, text), `${id} must hand on its own source`).toBe(true);
          expect(writesSystem).toBe(false);
          break;
        }
        case 'exempt':
          expect(writesSystem, `${id} is exempt but writes a system row`).toBe(false);
          expect(calls(text, 'parseAuditActor'), `${id} is exempt but reads an actor`).toBe(false);
          expect(entry.reason.length).toBeGreaterThan(0);
          break;
      }
    });
  }

  it('the checks see what they look for (a self-test of the reader)', () => {
    const push = byId.get('webhook-git_repo_push_handler');
    if (!push) throw new Error('the push task is not read');
    expect(calls(reach(push), 'recordPush')).toBe(true);
    expect(calls('x.recordPushTime(a)', 'recordPush')).toBe(false);
    // The id alone never counts as naming the source.
    expect(namesSource(push, push.block.replace(/PUSH_SOURCE(?=\s*,\s*sender)/, 'X'))).toBe(false);
  });
});

// ─── Reading hook-station ───────────────────────────────────────────────────

/** Trigger handles hook-station holds outside `Tasks`: the task each one starts. */
const LOCAL_TRIGGERS: Record<string, string> = { triggerCollabExternal: 'collab-external' };

/** The ids of the tasks `text` triggers (through `Tasks.X.trigger`, by id, or a local handle). */
function triggered(text: string): string[] {
  const ids = new Set<string>();
  for (const [, name] of text.matchAll(/\bTasks\.([\w$]+)\.(?:trigger|batchTrigger)\s*\(/g)) {
    const task = tasks.find(t => t.exportName === name);
    ids.add(task ? task.id : `unknown:${name}`);
  }
  for (const [, id] of text.matchAll(/\btasks\.trigger\(\s*'([^']+)'/g)) ids.add(id);
  for (const [handle, id] of Object.entries(LOCAL_TRIGGERS)) {
    if (new RegExp(`\\b${handle}\\b`).test(text)) ids.add(id);
  }
  return [...ids].sort();
}

/** The keys of the object literal assigned to `name` in `source`, each with its value's text. */
function handlerMap(source: string, name: string): Map<string, string> {
  // `[\\s\\S]*?\\s=`: the type annotation may hold `=>`.
  const at = new RegExp(`const\\s+${name}\\b[\\s\\S]*?\\s=\\s*\\{`).exec(source);
  if (!at) throw new Error(`no ${name}`);
  const open = (at.index ?? 0) + at[0].length - 1;
  const body = source.slice(open + 1, matchingClose(source, open) - 1);
  const map = new Map<string, string>();
  const keys = [...body.matchAll(/(?:^|\n)\s{2}'([^']+)':/g)];
  keys.forEach((key, i) => {
    const end = i + 1 < keys.length ? (keys[i + 1].index ?? body.length) : body.length;
    map.set(key[1], body.slice(key.index ?? 0, end));
  });
  return map;
}

function hookEvents(): Map<string, string> {
  const events = new Map<string, string>();
  const github = read(join(HOOK_ROUTES, 'github.ts'));
  for (const [key, text] of handlerMap(github, 'githubWebhookHandlers')) {
    events.set(`github:${key}`, withLocalCallees(github, text));
  }
  // `push` has no action: the route sends it to handlePush.
  expect(github).toMatch(/event === 'push'[\s\S]{0,80}handlePush\(/);
  events.set('github:push', withLocalCallees(github, 'handlePush()'));

  const gitlab = read(join(HOOK_ROUTES, 'gitlab.ts'));
  for (const [, event, fn] of gitlab.matchAll(/event === '([^']+)'\)\s*\{\s*await\s+([\w$]+)\(/g)) {
    events.set(`gitlab:${event}`, withLocalCallees(gitlab, `${fn}()`));
  }

  const stripe = read(join(HOOK_ROUTES, 'stripe.ts'));
  for (const [key, text] of handlerMap(stripe, 'stripeWebhookHandlers')) {
    events.set(`stripe:${key}`, withLocalCallees(stripe, text));
  }

  for (const route of ['autograde', 'resend']) {
    const source = read(join(HOOK_ROUTES, `${route}.ts`));
    const posts = [...source.matchAll(/fastify\.post\(\s*'([^']+)'/g)];
    expect(posts, `${route}.ts has one route`).toHaveLength(1);
    events.set(`${route}:${posts[0][1]}`, source);
  }
  return events;
}

describe('hook-station events: the tasks they start', () => {
  const events = hookEvents();

  it('reads the route files and the collab trigger handle', () => {
    expect(events.size).toBeGreaterThan(10);
    const collab = read(resolve(REPO_ROOT, 'apps/hook-station/src/collabExternal.ts'));
    expect(collab).toMatch(/COLLAB_EXTERNAL_TASK|'collab-external'/);
  });

  it('classifies every event, and names none that does not exist', () => {
    const unclassified = [...events.keys()].filter(event => !(event in EVENTS));
    expect(unclassified, 'classify these events in EVENTS').toEqual([]);
    const unknown = Object.keys(EVENTS).filter(event => !events.has(event));
    expect(unknown, 'these EVENTS entries name no event').toEqual([]);
  });

  for (const [event, entry] of Object.entries(EVENTS)) {
    it(`${event}: ${entry.kind}`, () => {
      const text = events.get(event);
      if (text === undefined) return; // reported above
      expect(calls(text, 'recordSystem'), 'hook-station writes no row itself').toBe(false);
      if (entry.kind === 'exempt') {
        expect(triggered(text), `${event} is exempt but starts tasks`).toEqual([]);
        return;
      }
      expect(triggered(text)).toEqual([...entry.tasks].sort());
      for (const id of entry.tasks) {
        expect(TASKS[id], `${id} is classified`).toBeDefined();
      }
    });
  }
});
