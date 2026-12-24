/**
 * Every Trigger.dev task and every webhook event is classified for the audit
 * log, so a new one cannot ship without someone deciding who writes the rows
 * of the changes it makes (AGENTS.md, "Writing audit rows").
 *
 * Tasks are read from disk: every `task({`, `schemaTask({`,
 * `schedules.task({` and `webhook({` in `src/workflows` (the directory
 * Trigger.dev loads), comments left out, with its `id` resolved (a literal, or a constant of its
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
 *   webhook — a `webhook({` task of `src/workflows/webhooks.ts`: the run
 *             Trigger.dev starts for a delivery its hosted endpoint verified.
 *             It writes nothing and starts nothing itself: it hands the
 *             delivery to `handler`, imported from `handlerIn` (a module of
 *             `src/webhooks`), whose events (`events:`) are classified below.
 *             Every `webhook({` task is of this kind, and no other task is.
 *   stored  — a `task({` of `src/workflows/inboundEvents.ts`: the run for a
 *             delivery the web app's receiver verified and stored
 *             (`inbound_events`; see `ROUTE_STARTERS`). As a `webhook` task, it
 *             writes nothing and starts nothing itself: it reads the row and
 *             hands it to `handler`, imported from `handlerIn`, which acts on
 *             the same events (`events:`) as the hosted endpoints' handler.
 *
 * Webhook events are read from the handler modules in `src/webhooks`: the
 * handler map keys of github.ts (and `push`), the events gitlab.ts compares
 * the `X-Gitlab-Event` header with, the handler map keys of stripe.ts, and
 * the event types resend.ts gives a delivery state. The handlers write no
 * audit row themselves (none of the modules calls `recordSystem`): each event
 * either triggers tasks (all classified above, and every trigger its handler
 * reaches is listed) or is exempt. The one row a handler saves itself is an
 * email's delivery state on a form link (`resend`), never a classroom's
 * coursework, roster or content.
 *
 * The Github and Gitlab tasks' filters (`filter:` in webhooks.ts) are read
 * too: a filter lets through exactly the events its handler acts on, so a
 * handler added without its filter (never run) or a filter wider than the
 * handlers (runs that do nothing) fails here.
 *
 * Autograding results come in through no webhook: a student repo's CI posts
 * to the web app (`ROUTE_STARTERS`), whose route stores the report and starts
 * `ingest_autograde_report` for it (or, where AUTOGRADE_CALLBACK_URL is unset,
 * the CI posts straight to Trigger.dev's API, which starts
 * `ingest_autograde_result`). A school's own Gitlab delivers its project hooks
 * to the web app too, at a route that stores the delivery and starts
 * `webhook-gitlab-instance`. A route is read the way a handler module is: the
 * tasks it starts are listed, and it writes no system row. A stored delivery
 * whose run the route could not start is started by `inbound-events-dispatch`
 * (`STORED_DELIVERY_TASKS`).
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
  | { kind: 'exempt'; reason: string }
  | { kind: 'webhook'; handler: string; handlerIn: string; events: string }
  | { kind: 'stored'; handler: string; handlerIn: string; events: string };

const SERVICES = 'packages/services/src/classmoji';

const system = (writer = 'recordSystem', writerIn?: string, via?: Writer['via']): TaskEntry =>
  writerIn
    ? { kind: 'system', writer, writerIn, ...(via ? { via } : {}) }
    : { kind: 'system', writer };
const exempt = (reason: string): TaskEntry => ({ kind: 'exempt', reason });

const WEBHOOK_HANDLERS = 'packages/tasks/src/webhooks';
/** A `webhook({` task: hands its delivery to `handler` of `src/webhooks/<events>.ts`. */
const webhook = (events: string, handler: string): TaskEntry => ({
  kind: 'webhook',
  handler,
  handlerIn: `${WEBHOOK_HANDLERS}/${events}.ts`,
  events,
});

const STARTED_BY_A_PERSON =
  'started by a person (publish, sync, import, a join, a staff action): the request that started it writes the row';
const DERIVED =
  'rebuilds derived data (an index, a cache, a thumbnail, analytics) from content already recorded';

const TASKS: Record<string, TaskEntry> = {
  // ── Webhook deliveries: the runs Trigger.dev starts, one per delivery ──
  'webhook-github': webhook('github', 'handleGithubEvent'),
  // One per Gitlab (an endpoint holds one secret); both hand to the same handler.
  'webhook-gitlab': webhook('gitlab', 'handleGitlabEvent'),
  'webhook-gitlab-classmoji': webhook('gitlab', 'handleGitlabEvent'),
  'webhook-stripe': webhook('stripe', 'handleStripeEvent'),
  'webhook-resend': webhook('resend', 'handleResendEvent'),
  // A school's own Gitlab: the web app's receiver stored the delivery
  // (`ROUTE_STARTERS`); the run hands it to the handler for that instance.
  'webhook-gitlab-instance': {
    kind: 'stored',
    handler: 'handleGitlabInstanceEvent',
    handlerIn: `${WEBHOOK_HANDLERS}/gitlab.ts`,
    events: 'gitlab',
  },

  // ── What the webhook handlers start: no person in Classmoji acting ──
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
  // Started for a CI job. `_report`: by the web app's api.autograde route
  // (`ROUTE_STARTERS`), for a report it stored. `_result`: by the job itself
  // through Trigger.dev's API, from a workflow written with no callback URL.
  ingest_autograde_report: exempt(
    'advisory results only, never a grade: each ingest is its own autograding_results row (repo, commit, run, time)'
  ),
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
  'inbound-events-dispatch': exempt(
    'starts the run of a stored delivery the web app could not start (`STORED_DELIVERY_TASKS`), and drops old handed-over rows: the runs it starts are classified themselves'
  ),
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

const DELIVERY_STATE = "an email's delivery state on its form link; no classroom data";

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
  'resend:email.bounced': { kind: 'exempt', reason: DELIVERY_STATE },
  'resend:email.delivery_delayed': { kind: 'exempt', reason: DELIVERY_STATE },
  'resend:email.complained': { kind: 'exempt', reason: DELIVERY_STATE },
  'resend:email.delivered': { kind: 'exempt', reason: DELIVERY_STATE },
};

// ─── Reading the tasks ──────────────────────────────────────────────────────

const TASKS_DIR = resolve(REPO_ROOT, 'packages/tasks/src');
const WORKFLOWS = join(TASKS_DIR, 'workflows');
const WEBHOOKS = join(TASKS_DIR, 'webhooks');
/** The handler modules of `src/webhooks`: every one is read below. */
const WEBHOOK_MODULES = ['collabExternal', 'github', 'gitlab', 'resend', 'stripe'];

/**
 * Web app routes that start a task for a caller that is no person and no
 * webhook provider: the route (from the repository root), with the tasks its
 * text triggers. Each task is classified in TASKS.
 */
const ROUTE_STARTERS: Record<string, string[]> = {
  // A student repo's CI (Github Actions, Gitlab CI) reporting its results.
  'apps/webapp/app/routes/api.autograde/route.ts': ['ingest_autograde_report'],
  // A school's own Gitlab delivering a project hook.
  'apps/webapp/app/routes/api.webhooks.gitlab.$webhookId/route.ts': ['webhook-gitlab-instance'],
};

/**
 * The tasks that run a delivery the web app stored (`inbound_events`), each
 * started by its route above with the row's id. `inbound-events-dispatch`
 * starts the same ones, and no other, for rows whose run was never started.
 */
const STORED_DELIVERY_TASKS = ['ingest_autograde_report', 'webhook-gitlab-instance'];

const read = (file: string) => stripComments(readFileSync(file, 'utf8'));

interface FoundTask {
  id: string;
  file: string;
  source: string;
  /** How it is declared: `task`, `schemaTask`, `schedules.task` or `webhook`. */
  opener: string;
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
    // `webhook({` and not `webhooks.endpoint.define({`: an endpoint is a URL, not a run.
    const opener = /(?:^|[^.\w])(schemaTask|schedules\.task|task|webhook)\(\{/g;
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
      found.push({ id, file, source, opener: match[1], block, idExpr, exportName });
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
        case 'webhook': {
          expect(task.opener, `${id} must be declared with webhook({`).toBe('webhook');
          expect(task.file).toBe(join(WORKFLOWS, 'webhooks.ts'));
          expect(calls(text, entry.handler), `${id} must call ${entry.handler}`).toBe(true);
          const handlerFile = resolve(REPO_ROOT, entry.handlerIn);
          expect(handlerFile).toBe(join(WEBHOOKS, `${entry.events}.ts`));
          expect(importedFrom(task.file, task.source, entry.handler), entry.handler).toBe(
            handlerFile
          );
          expect(
            new RegExp(`export async function ${entry.handler}\\(`).test(read(handlerFile)),
            `${entry.handlerIn} must export ${entry.handler}`
          ).toBe(true);
          // The run only routes: the handler's events say what is started.
          expect(writesSystem, `${id} writes no row itself`).toBe(false);
          expect(calls(text, 'parseAuditActor'), `${id} has no actor`).toBe(false);
          expect(triggered(text), `${id} starts tasks only through its handler`).toEqual([]);
          break;
        }
        case 'stored': {
          expect(task.opener, `${id} is no hosted endpoint's run`).toBe('task');
          expect(task.file).toBe(join(WORKFLOWS, 'inboundEvents.ts'));
          // It runs a stored row, and only one a receiver stored for it.
          expect(calls(text, 'inboundEvent.findById'), `${id} reads the stored delivery`).toBe(
            true
          );
          expect(calls(text, entry.handler), `${id} must call ${entry.handler}`).toBe(true);
          const handlerFile = resolve(REPO_ROOT, entry.handlerIn);
          expect(handlerFile).toBe(join(WEBHOOKS, `${entry.events}.ts`));
          expect(importedFrom(task.file, task.source, entry.handler), entry.handler).toBe(
            handlerFile
          );
          expect(
            new RegExp(`export async function ${entry.handler}\\(`).test(read(handlerFile)),
            `${entry.handlerIn} must export ${entry.handler}`
          ).toBe(true);
          // The run only routes: the handler's events say what is started.
          expect(writesSystem, `${id} writes no row itself`).toBe(false);
          expect(calls(text, 'parseAuditActor'), `${id} has no actor`).toBe(false);
          expect(triggered(text), `${id} starts tasks only through its handler`).toEqual([]);
          // A route stores the delivery and starts this run.
          expect(
            Object.values(ROUTE_STARTERS).some(started => started.includes(id)),
            `${id} is started by a route of ROUTE_STARTERS`
          ).toBe(true);
          break;
        }
      }
    });
  }

  it('every webhook({ task is classified as a webhook, and nothing else is', () => {
    const declared = tasks.filter(task => task.opener === 'webhook').map(task => task.id);
    expect(declared.length).toBeGreaterThan(0);
    const classified = Object.entries(TASKS)
      .filter(([, entry]) => entry.kind === 'webhook')
      .map(([id]) => id);
    expect([...declared].sort()).toEqual([...classified].sort());
    // All of them live in the one file the README and the setup script name.
    for (const task of tasks.filter(t => t.opener === 'webhook')) {
      expect(task.file).toBe(join(WORKFLOWS, 'webhooks.ts'));
    }
  });

  it('the checks see what they look for (a self-test of the reader)', () => {
    const push = byId.get('webhook-git_repo_push_handler');
    if (!push) throw new Error('the push task is not read');
    expect(calls(reach(push), 'recordPush')).toBe(true);
    expect(calls('x.recordPushTime(a)', 'recordPush')).toBe(false);
    // The id alone never counts as naming the source.
    expect(namesSource(push, push.block.replace(/PUSH_SOURCE(?=\s*,\s*sender)/, 'X'))).toBe(false);
    // A webhook task is found, and an endpoint declaration is not one.
    const github = byId.get('webhook-github');
    expect(github?.opener).toBe('webhook');
    expect(byId.has('github')).toBe(false);
    expect(github && importedFrom(github.file, github.source, 'handleGithubEvent')).toBe(
      join(WEBHOOKS, 'github.ts')
    );
    expect(github && importedFrom(github.file, github.source, 'handleNothing')).toBeNull();
    // A trigger is seen however the handle is reached, and an unknown one is reported.
    expect(triggered('await ingestAutogradeResultTask.trigger({')).toEqual([
      'ingest_autograde_result',
    ]);
    expect(triggered('await Tasks.contentAssetsSyncTask.trigger(')).toEqual([
      'content-assets-sync',
    ]);
    expect(triggered('await Tasks.contentAssetsSyncTask.batchTrigger([')).toEqual([
      'content-assets-sync',
    ]);
    expect(triggered("await tasks.trigger('collab-external', payload)")).toEqual([
      'collab-external',
    ]);
    expect(triggered('await somethingElse.trigger(payload)')).toEqual(['unknown:somethingElse']);
    expect(triggered('await tasks.trigger(id, payload)')).toEqual(['unknown:tasks']);
    expect(triggered('typeof Tasks.memberAddedHandlerTask.trigger>[0]')).toEqual([]);
    expect(triggered('{ trigger: triggerCollabExternal }')).toEqual(['collab-external']);
  });
});

// ─── Reading the webhook handlers ───────────────────────────────────────────

/** Trigger handles a handler holds outside `Tasks`: the task each one starts. */
const LOCAL_TRIGGERS: Record<string, string> = { triggerCollabExternal: 'collab-external' };

/**
 * The ids of the tasks `text` triggers: through a task's exported handle
 * (`Tasks.X.trigger(`, or `X.trigger(` where the module imports the task
 * itself), by id (`tasks.trigger('id'`), or through a local handle. A
 * `.trigger(` on anything else is reported as `unknown:<receiver>`, so no
 * trigger goes unlisted.
 */
function triggered(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(/([\w$]+)\.(?:trigger|batchTrigger)\s*\(\s*('([^']+)')?/g)) {
    const [, name, , literal] = match;
    if (name === 'tasks' && literal) {
      ids.add(literal);
      continue;
    }
    const task = name === 'tasks' ? undefined : tasks.find(t => t.exportName === name);
    ids.add(task ? task.id : `unknown:${name}`);
  }
  for (const [handle, id] of Object.entries(LOCAL_TRIGGERS)) {
    if (new RegExp(`\\b${handle}\\b`).test(text)) ids.add(id);
  }
  return [...ids].sort();
}

/** The file `source` (of `file`) imports the value `name` from, or null. */
function importedFrom(file: string, source: string, name: string): string | null {
  for (const [, names, spec] of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']+)'/g)) {
    if (names.split(',').some(n => n.trim() === name)) return resolveImport(file, spec);
  }
  return null;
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

const handlerModule = (name: string) => read(join(WEBHOOKS, `${name}.ts`));

/** The functions of gitlab.ts that take a delivery: a hosted endpoint's, and a stored one's. */
const GITLAB_HANDLERS = ['handleGitlabEvent', 'handleGitlabInstanceEvent'];

/** The `X-Gitlab-Event` values `text` compares the header with, each with the function it awaits. */
const hookBranches = (text: string): Array<[string, string]> =>
  [...text.matchAll(/event === '([^']+)'\)\s*\{\s*await\s+([\w$]+)\(/g)].map(m => [m[1], m[2]]);

/**
 * The events gitlab.ts acts on, each with the function it is sent to. Every
 * comparison in the module belongs to one of `GITLAB_HANDLERS`, and they all
 * send an event to the same function.
 */
function gitlabHooks(gitlab: string): Map<string, string> {
  const hooks = new Map<string, string>();
  let compared = 0;
  for (const name of GITLAB_HANDLERS) {
    const handler = topLevelDeclaration(gitlab, name);
    if (!handler) throw new Error(`gitlab.ts: no ${name}`);
    for (const [event, fn] of hookBranches(handler)) {
      compared += 1;
      if (hooks.has(event) && hooks.get(event) !== fn) {
        throw new Error(`gitlab.ts: ${event} is sent to ${hooks.get(event)} and to ${fn}`);
      }
      hooks.set(event, fn);
    }
  }
  if (compared !== hookBranches(gitlab).length) {
    throw new Error('gitlab.ts compares the event outside the handlers this test reads');
  }
  return hooks;
}

function webhookEvents(): Map<string, string> {
  const events = new Map<string, string>();
  const github = handlerModule('github');
  for (const [key, text] of handlerMap(github, 'githubWebhookHandlers')) {
    events.set(`github:${key}`, withLocalCallees(github, text));
  }
  // `push` has no action: the handler sends it to handlePush.
  expect(github).toMatch(/event === 'push'[\s\S]{0,80}handlePush\(/);
  events.set('github:push', withLocalCallees(github, 'handlePush()'));

  // Both Gitlab handlers (a hosted endpoint's, and a stored delivery's) send
  // an event to the same function: read once per event, checked below.
  const gitlab = handlerModule('gitlab');
  for (const [event, fn] of gitlabHooks(gitlab)) {
    events.set(`gitlab:${event}`, withLocalCallees(gitlab, `${fn}()`));
  }

  const stripe = handlerModule('stripe');
  for (const [key, text] of handlerMap(stripe, 'stripeWebhookHandlers')) {
    events.set(`stripe:${key}`, withLocalCallees(stripe, text));
  }

  // Resend: the event types `interpret` gives a delivery state. One function
  // saves them all, so each is checked against the whole module.
  const resend = handlerModule('resend');
  const interpret = topLevelDeclaration(resend, 'interpret');
  if (!interpret) throw new Error('resend.ts: no interpret');
  for (const [, type] of interpret.matchAll(/\bcase\s+'([^']+)'\s*:/g)) {
    events.set(`resend:${type}`, resend);
  }
  return events;
}

describe('webhook events: the tasks they start', () => {
  const events = webhookEvents();

  it('reads every handler module, and the collab trigger handle', () => {
    expect(events.size).toBeGreaterThan(15);
    const modules = readdirSync(WEBHOOKS)
      .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map(f => f.replace(/\.ts$/, ''))
      .sort();
    expect(modules, 'a new module of src/webhooks must be read here').toEqual(WEBHOOK_MODULES);
    const collab = handlerModule('collabExternal');
    expect(collab).toMatch(/COLLAB_EXTERNAL_TASK|'collab-external'/);
    expect(constValue(collab, 'COLLAB_EXTERNAL_TASK')).toBe(LOCAL_TRIGGERS.triggerCollabExternal);
    // The handle github.ts holds is the one collabExternal.ts makes for that task.
    expect(handlerModule('github')).toMatch(
      /const triggerCollabExternal = createCollabExternalTrigger\(/
    );
  });

  it('the webhook handlers call recordSystem nowhere', () => {
    for (const name of WEBHOOK_MODULES) {
      const source = handlerModule(name);
      expect(calls(source, 'recordSystem'), `${name}.ts writes no row itself`).toBe(false);
      expect(source.includes('recordSystem'), `${name}.ts names no system writer`).toBe(false);
      expect(calls(source, 'parseAuditActor'), `${name}.ts has no actor`).toBe(false);
    }
  });

  it('every provider with events has a webhook task, and every webhook task has events', () => {
    const providers = new Set([...events.keys()].map(event => event.slice(0, event.indexOf(':'))));
    const served = new Set(
      Object.values(TASKS).flatMap(entry => (entry.kind === 'webhook' ? [entry.events] : []))
    );
    expect([...providers].sort()).toEqual([...served].sort());
    // A stored delivery's run serves a provider that has a hosted endpoint too.
    for (const entry of Object.values(TASKS)) {
      if (entry.kind === 'stored') expect(served.has(entry.events), entry.events).toBe(true);
    }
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
      expect(calls(text, 'recordSystem'), 'a webhook handler writes no row itself').toBe(false);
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

// ─── Reading the filters ────────────────────────────────────────────────────

/**
 * What a filter lets through: each `||` clause is one header value (`header`
 * names the header), alone or with the actions (`actionField`) it is limited
 * to. Null for the actions when the clause names none. Anything else in a
 * filter is not read, and throws.
 */
function filterClauses(
  filter: string,
  header: string,
  actionField: string
): Map<string, string[] | null> {
  const field = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const clause = new RegExp(
    `^\\(?\\s*header\\.${field(header)} == '([^']+)'` +
      `(?:\\s*&&\\s*${field(actionField)} (?:== '([^']+)'|in \\[([^\\]]*)\\]))?\\s*\\)?$`
  );
  const clauses = new Map<string, string[] | null>();
  for (const part of filter.split('||').map(text => text.trim())) {
    const match = clause.exec(part);
    if (!match) throw new Error(`a filter clause this test cannot read: ${part}`);
    const [, event, one, list] = match;
    if (clauses.has(event)) throw new Error(`${event} is in the filter twice`);
    const actions =
      one !== undefined
        ? [one]
        : list !== undefined
          ? list.split(',').map(item => {
              const quoted = /^\s*'([^']+)'\s*$/.exec(item);
              if (!quoted) throw new Error(`an action this test cannot read: ${item}`);
              return quoted[1];
            })
          : null;
    clauses.set(event, actions);
  }
  return clauses;
}

/** The `filter:` of a webhook task's config: its literal, or the constant it names. */
function filterOf(id: string): string {
  const task = byId.get(id);
  if (!task) throw new Error(`${id} is not read`);
  const literal = /\bfilter:\s*"([^"]+)"/.exec(task.block)?.[1];
  if (literal) return literal;
  const name = /\bfilter:\s*([A-Z_]+)\b/.exec(task.block)?.[1];
  const value = name && new RegExp(`const ${name}\\s*=\\s*"([^"]+)"`).exec(task.source)?.[1];
  if (!value) throw new Error(`${id}: cannot read its filter`);
  return value;
}

describe('webhook filters: exactly the events the handlers act on', () => {
  it('Github: push, and each `event.action` key of githubWebhookHandlers', () => {
    const clauses = filterClauses(filterOf('webhook-github'), 'x-github-event', 'event.action');
    const allowed = [...clauses].flatMap(([event, actions]) =>
      actions === null ? [event] : actions.map(action => `${event}.${action}`)
    );
    const handled = [
      // `push` has no action: handleGithubEvent sends it to handlePush.
      'push',
      ...handlerMap(handlerModule('github'), 'githubWebhookHandlers').keys(),
    ];
    expect(handled.length).toBeGreaterThan(5);
    expect([...allowed].sort()).toEqual([...handled].sort());
    // No action is named twice, and push is let through whatever it carries.
    expect(new Set(allowed).size).toBe(allowed.length);
    expect(clauses.get('push')).toBeNull();
  });

  it('Gitlab: Push Hook, and Issue Hook for the two actions handleIssue acts on', () => {
    const gitlab = handlerModule('gitlab');
    const handleIssue = topLevelDeclaration(gitlab, 'handleIssue');
    if (!handleIssue) throw new Error('gitlab.ts: no handleIssue');
    const issueActions = [
      ...new Set([...handleIssue.matchAll(/\baction [!=]== '([^']+)'/g)].map(m => m[1])),
    ].sort();
    expect(issueActions).toEqual(['close', 'reopen']);
    const hooks = [...gitlabHooks(gitlab).keys()].sort();
    expect(hooks).toEqual(['Issue Hook', 'Push Hook']);
    // A hosted endpoint's handler and a stored delivery's act on the same events.
    for (const name of GITLAB_HANDLERS) {
      const handler = topLevelDeclaration(gitlab, name);
      expect(
        handler &&
          hookBranches(handler)
            .map(([event]) => event)
            .sort(),
        name
      ).toEqual(hooks);
    }

    for (const id of ['webhook-gitlab', 'webhook-gitlab-classmoji']) {
      const clauses = filterClauses(
        filterOf(id),
        'x-gitlab-event',
        'event.object_attributes.action'
      );
      expect([...clauses.keys()].sort(), id).toEqual(hooks);
      expect(clauses.get('Push Hook'), id).toBeNull();
      expect([...(clauses.get('Issue Hook') ?? [])].sort(), id).toEqual(issueActions);
    }

    // The web app's receiver has no filter expression: its `isRead` stores the
    // same events, and the same two issue actions.
    const receiver = read(
      resolve(REPO_ROOT, 'apps/webapp/app/routes/api.webhooks.gitlab.$webhookId/route.ts')
    );
    const isRead = topLevelDeclaration(receiver, 'isRead');
    if (!isRead) throw new Error('the Gitlab receiver route: no isRead');
    expect(
      [...new Set([...isRead.matchAll(/event [!=]== '([^']+)'/g)].map(m => m[1]))].sort()
    ).toEqual(hooks);
    expect(
      [...new Set([...isRead.matchAll(/\baction === '([^']+)'/g)].map(m => m[1]))].sort()
    ).toEqual(issueActions);
    expect(receiver).toMatch(/!isRead\(event, body\)\) \{\s*return json\(\{ ignored: true \}/);
  });

  it('reads a filter strictly (a self-test of the reader)', () => {
    const read = (filter: string) => [...filterClauses(filter, 'x-e', 'event.action')];
    expect(read("header.x-e == 'a' || (header.x-e == 'b' && event.action in ['c', 'd'])")).toEqual([
      ['a', null],
      ['b', ['c', 'd']],
    ]);
    expect(read("(header.x-e == 'b' && event.action == 'c')")).toEqual([['b', ['c']]]);
    // Another field, another operator or a repeated event is not passed over.
    expect(() => read("header.x-e == 'a' && event.other == 'c'")).toThrow();
    expect(() => read("header.x-e != 'a'")).toThrow();
    expect(() => read("header.x-e == 'a' || header.x-e == 'a'")).toThrow();
    expect(() => read("event.action == 'c'")).toThrow();
  });
});

// ─── Reading the routes that start tasks ────────────────────────────────────

describe('web app routes that start tasks for no person', () => {
  for (const [route, started] of Object.entries(ROUTE_STARTERS)) {
    it(`${route}: ${started.join(', ')}`, () => {
      const file = resolve(REPO_ROOT, route);
      expect(existsSync(file), `${route} exists`).toBe(true);
      const text = read(file);
      expect(text).toMatch(/export const action\b/);
      expect(triggered(text)).toEqual([...started].sort());
      for (const id of started) {
        expect(byId.has(id), `${id} is a task`).toBe(true);
        expect(TASKS[id], `${id} is classified`).toBeDefined();
      }
      // The route decides nothing about the audit log: no row, no actor.
      expect(text.includes('recordSystem'), `${route} names no system writer`).toBe(false);
      expect(calls(text, 'parseAuditActor'), `${route} has no actor`).toBe(false);
    });
  }

  /** The ids `id`'s task and handler sources trigger, by the file that does. */
  const workerStarters = (id: string): string[] =>
    [
      ...new Map(tasks.map(task => [task.file, task.source])),
      ...WEBHOOK_MODULES.map((name): [string, string] => [name, handlerModule(name)]),
    ]
      .filter(([, source]) => triggered(source).includes(id))
      .map(([file]) => file);

  it('ingest_autograde_result is started by no route, webhook event or worker code: only by a CI job, through the API', () => {
    const starters = Object.entries(ROUTE_STARTERS)
      .filter(([, started]) => started.includes('ingest_autograde_result'))
      .map(([route]) => route);
    expect(starters).toEqual([]);
    const fromEvents = Object.entries(EVENTS).filter(
      ([, entry]) => entry.kind === 'tasks' && entry.tasks.includes('ingest_autograde_result')
    );
    expect(fromEvents).toEqual([]);
    expect(workerStarters('ingest_autograde_result')).toEqual([]);
  });

  it('each stored-delivery task is started by exactly one route, by no webhook event, and in the worker only by inbound-events-dispatch', () => {
    const dispatcher = byId.get('inbound-events-dispatch');
    if (!dispatcher) throw new Error('inbound-events-dispatch is not read');
    for (const id of STORED_DELIVERY_TASKS) {
      const starters = Object.entries(ROUTE_STARTERS).filter(([, started]) => started.includes(id));
      expect(starters.length, `${id} has one route`).toBe(1);
      const fromEvents = Object.entries(EVENTS).filter(
        ([, entry]) => entry.kind === 'tasks' && entry.tasks.includes(id)
      );
      expect(fromEvents, id).toEqual([]);
      // The dispatcher picks the task by the row's source and starts it
      // through a local name: read its handle there.
      const handle = byId.get(id)?.exportName;
      expect(handle, `${id} is exported`).toBeTruthy();
      expect(new RegExp(`\\?\\s*${handle}\\b`).test(dispatcher.block), `${id} is dispatched`).toBe(
        true
      );
      // No other task or handler module triggers it by its handle or its id.
      expect(workerStarters(id), id).toEqual([]);
    }
    // Every task a route starts for a stored delivery is listed, and the
    // dispatcher starts nothing else: its one trigger is on the picked task.
    expect(Object.values(ROUTE_STARTERS).flat().sort()).toEqual([...STORED_DELIVERY_TASKS].sort());
    expect(triggered(dispatcher.block)).toEqual(['unknown:target']);
    const picked = /const target =([\s\S]*?);/.exec(dispatcher.block)?.[1] ?? '';
    const handles = [...picked.matchAll(/\?\s*([\w$]+Task)\b/g)].map(m => m[1]);
    expect(handles.map(name => tasks.find(t => t.exportName === name)?.id).sort()).toEqual(
      [...STORED_DELIVERY_TASKS].sort()
    );
    // Each route and the dispatcher use one key for one row's run.
    expect(dispatcher.block).toMatch(/idempotencyKeys\.create\(inboundEventRunKey\(row\.id\)/);
    for (const [route] of Object.entries(ROUTE_STARTERS)) {
      expect(read(resolve(REPO_ROOT, route)), route).toMatch(
        /idempotencyKey: Tasks\.inboundEventRunKey\(id\)/
      );
    }
  });
});
