/**
 * Tool/resource registry — the uniform enforcement layer (S5, S6, S7).
 *
 * Every capability this server exposes is declared as a `ToolDefinition` /
 * `ResourceDefinition` and registered here. The registry — not the handler —
 * enforces, in order, BEFORE any handler code runs:
 *
 *   1. scope   (S7: every surface declares 'read' or 'write'; tokens missing
 *               the scope never even see the tool in tools/list, and a
 *               defense-in-depth check runs again at call time)
 *   2. rate limit (S6: per-user per-tool token bucket)
 *   3. classroom + role resolution (when `roles` is non-null the tool MUST
 *      take a `classroom` ('org/slug') argument; the registry resolves it,
 *      applies the role set and the UNPUBLISHED entry gate, and hands the
 *      handler a ready ClassroomContext)
 *   4. mutation gate (write-scope tools on a classroom: non-owners mutate
 *      only when the classroom is ACTIVE; `readerState` tools skip it and keep
 *      only the entry gate of step 3)
 *
 * and AFTER it records a staff read (`auditRead`), adds `audit_incomplete: true`
 * to a write whose change is saved but whose audit row could not be written
 * (`writeAudit`), and, for classroom-bound surfaces, adds a `<field>_local`
 * rendering in the classroom's time zone next to every timestamp (see
 * localTimes.ts). A call refused in a classroom (not a member, the role, the
 * classroom's state, the plan, …) writes its ACCESS_DENIED row on the way out
 * (refusalAudit.ts), without changing the answer.
 *
 * Handlers are wrapped so ANY thrown error becomes a structured `isError`
 * tool result (S5) — never a hung request or a crashed process.
 *
 * HOW TO ADD A TOOL (Phase 2):
 *   1. Create src/tools/<name>.ts exporting a `ToolDefinition`.
 *   2. Import and add it to the list in src/tools/index.ts.
 *   3. In the handler, do S1 target-ownership checks by comparing ids
 *      against `ctx.classroom.classroomId`, route mutations through
 *      packages/services orchestrators, and write an audit-log entry for
 *      every mutation with `writeAudit` (mcp/audit.ts), awaited, after the
 *      change. A row that cannot be written does not fail the call: the
 *      registry adds `audit_incomplete: true` to its result (step 6).
 *      Exception: the platform-wide feedback board (tools/feedback.ts) writes
 *      no audit rows, by decision, matching the webapp.
 * Resources follow the same shape via `ResourceDefinition` (scope is always
 * 'read'); they get the identical enforcement pipeline.
 */

import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceTemplate,
  UriTemplate,
} from '@modelcontextprotocol/server';
import { ClassmojiService } from '@classmoji/services';
import { ASK_MOJI_CLIENT_ID } from '@classmoji/auth/mcp-token';
import { reportError } from '@classmoji/utils/error-report';
import type { Role } from '@classmoji/database/client';
import type { z } from 'zod';
import type { Viewer } from '../auth/resolveViewer.ts';
import { resolveClassroomContext, type ClassroomContext } from '../authz/classroomContext.ts';
import { canEnterClassroom } from '@classmoji/utils/classroom-entry';
import { assertMutationAllowed, withinRoleCeiling } from '../authz/pure.ts';
import { ToolError, type ToolErrorKind } from './errors.ts';
import { DEFAULT_RATE_LIMIT, tryConsume, type RateLimitConfig } from './rateLimit.ts';
import { localizePayload, localizeToolResult, renderZone } from './localTimes.ts';
import { jsonText } from './jsonText.ts';
import { auditRead, withAuditIncomplete, type ReadAudit } from './audit.ts';
import { recordRefusal } from './refusalAudit.ts';
import { toolInputSchema, type ToolInputSchema } from './toolInputSchema.ts';
import { MAX_TOOL_INPUT_ELEMENTS, type HandlerTracker } from './inputLimits.ts';
import { visibleMemberships } from '../memberships.ts';

export type Scope = 'read' | 'write';

/** A tool's input as a zod raw shape: one zod schema per argument. */
export type ToolInputShape = Record<string, z.ZodType>;

/** Context handed to every handler after the enforcement pipeline passes. */
export interface ToolContext {
  viewer: Viewer;
  /** Present iff the tool declared a non-null `roles` (classroom-bound). */
  classroom?: ClassroomContext;
  /**
   * Set by `writeAudit` when a row of this call could not be written (the
   * change it describes is saved). The registry then adds
   * `audit_incomplete: true` to a write's successful result.
   */
  auditIncomplete?: boolean;
}

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ [key: string]: unknown; type: 'text'; text: string }>;
  isError?: boolean;
}

export interface ToolDefinition<Args = Record<string, unknown>> {
  /** Unique tool name (platform vocabulary, snake_case — e.g. 'grade_add'). */
  name: string;
  title: string;
  description: string;
  /** S7: every tool declares exactly one scope. */
  scope: Scope;
  /**
   * Per-classroom role gate. `null` = any authenticated user (identity /
   * bootstrap tools). Non-null = the tool is classroom-bound: its inputSchema
   * MUST include `classroom: z.string()` taking an `org/slug` reference, and
   * the registry resolves + role-gates it before the handler runs. Use the
   * route-derived tiers from plan §4.2 — never guess.
   */
  roles: readonly Role[] | null;
  /** One zod schema per argument; registered as `toolArguments(shape)`, strict (toolInputSchema.ts). */
  inputSchema: ToolInputShape;
  /**
   * MCP behavioral hints surfaced to clients (tools/list `annotations`).
   * `readOnlyHint` is derived from `scope` automatically — do NOT set it here.
   * These fields describe the WRITE surface so a client can decide whether to
   * run a call silently or pause for human confirmation:
   *   - `destructive`: the call deletes/removes data or access (a client should
   *     double-check before running). Deletes/removes → true; pure creates/
   *     updates/upserts → false. Defaults to `true` when omitted on a write, so
   *     an unclassified new tool errs toward "make the human confirm".
   *   - `idempotent`: repeating the call with the same args has no additional
   *     effect (e.g. upserts). Meaningful only for writes; defaults false.
   *   - `openWorld`: the call ripples to an external system (GitHub) rather than
   *     just our own database. Defaults false (closed classroom domain).
   */
  annotations?: {
    destructive?: boolean;
    idempotent?: boolean;
    openWorld?: boolean;
  };
  /** Optional per-tool override of the default rate limit (S6). */
  rateLimit?: RateLimitConfig;
  /**
   * A write that changes only the CALLER's own reader state (a page section
   * checked or unlocked), not the classroom's content. Such a tool follows the
   * classroom ENTRY rule instead of the mutation rule, like the same act on
   * the page: allowed in a LOCKED (archived) classroom, still refused to
   * non-owners in an UNPUBLISHED one (the entry gate in step 3 is kept). Only
   * for classroom-bound write tools.
   */
  readerState?: boolean;
  /**
   * Set on a classroom-bound read that returns other people's data (rosters,
   * submissions, grades, regrades, teams): the registry records each
   * successful call in the audit log as a VIEW row (mcp/audit.ts). Leave it
   * off for course content and the caller's own data.
   */
  auditRead?: ReadAudit;
  handler: (args: Args, ctx: ToolContext) => Promise<ToolResult>;
}

/**
 * A read-only MCP resource (plan §7). Mirrors ToolDefinition: same scope
 * declaration (S7 — always 'read', still declared AND enforced), same
 * rate-limit hook (S6), same classroom/role resolution. Classroom-bound
 * resources address the classroom through `{org}`/`{slug}` URI-template
 * variables instead of a `classroom` argument.
 *
 * Error mapping for resource reads (there is no `isError` result shape for
 * resources, so failures become JSON-RPC errors — see RESOURCE_ERROR_CODES):
 *   invalid_params → -32602, not_found → -32602 (the MCP spec's code for an
 *   unknown resource; data.kind says 'not_found'), forbidden → -32003,
 *   rate_limited → -32005, internal → -32603.
 */
export interface ResourceDefinition {
  /** Unique resource name (snake/kebab, e.g. 'roster'). */
  name: string;
  /**
   * RFC 6570 URI template (e.g. 'classmoji://{org}/{slug}/roster') or a
   * static URI when there is nothing to parameterize (e.g. 'classmoji://me').
   * When `roles` is non-null the template MUST contain `{org}` and `{slug}`.
   */
  uriTemplate: string;
  title: string;
  description: string;
  /** S7: resources are read-only; the 'read' scope is still declared + enforced. */
  scope: 'read';
  /**
   * Same semantics as ToolDefinition.roles: `null` = any authenticated user;
   * non-null = classroom-bound — the registry resolves `{org}/{slug}` from
   * the URI, applies the role set + UNPUBLISHED entry gate, and hands the
   * handler a ready ClassroomContext. Route-derived tiers only (plan §4.2).
   */
  roles: readonly Role[] | null;
  /** Optional per-resource override of the default rate limit (S6). */
  rateLimit?: RateLimitConfig;
  /** Defaults to 'application/json'. */
  mimeType?: string;
  /** Same as ToolDefinition.auditRead; `ids` reads the URI-template variables. */
  auditRead?: ReadAudit;
  /**
   * Returns a JSON-serializable payload; the registry wraps it into MCP
   * resource contents. `vars` are the matched URI-template variables.
   */
  handler: (vars: Record<string, string>, ctx: ToolContext, uri: URL) => Promise<unknown>;
}

const toolDefinitions = new Map<string, ToolDefinition<never>>();
const resourceDefinitions = new Map<string, ResourceDefinition>();

export function registerToolDefinition<Args>(def: ToolDefinition<Args>): void {
  if (toolDefinitions.has(def.name)) {
    throw new Error(`[mcp] duplicate tool definition: ${def.name}`);
  }
  if (def.roles && !('classroom' in def.inputSchema)) {
    // Fail at startup, not at call time: a role-gated tool without a
    // classroom argument has nothing to gate against.
    throw new Error(
      `[mcp] tool '${def.name}' declares roles but its inputSchema has no 'classroom' argument`
    );
  }
  if (def.readerState && (def.scope !== 'write' || !def.roles)) {
    // The flag only ever relaxes the mutation gate of a classroom-bound write.
    throw new Error(
      `[mcp] tool '${def.name}' declares readerState but is not a classroom-bound write`
    );
  }
  if (def.auditRead && (def.scope !== 'read' || !def.roles)) {
    // A VIEW row needs a classroom, and writes record their own rows.
    throw new Error(
      `[mcp] tool '${def.name}' declares auditRead but is not a classroom-bound read`
    );
  }
  toolDefinitions.set(def.name, def as ToolDefinition<never>);
}

export function listToolDefinitions(): ToolDefinition<never>[] {
  return [...toolDefinitions.values()];
}

export function registerResourceDefinition(def: ResourceDefinition): void {
  if (resourceDefinitions.has(def.name)) {
    throw new Error(`[mcp] duplicate resource definition: ${def.name}`);
  }
  if (def.scope !== 'read') {
    // S7: resources are the read surface — writes are tools.
    throw new Error(`[mcp] resource '${def.name}' must declare the 'read' scope`);
  }
  if (def.roles) {
    const vars = new UriTemplate(def.uriTemplate).variableNames;
    if (!vars.includes('org') || !vars.includes('slug')) {
      // Fail at startup: a role-gated resource without {org}/{slug} variables
      // has no classroom to gate against.
      throw new Error(
        `[mcp] resource '${def.name}' declares roles but its uriTemplate lacks {org}/{slug} variables`
      );
    }
  }
  if (def.auditRead && !def.roles) {
    throw new Error(`[mcp] resource '${def.name}' declares auditRead but is not classroom-bound`);
  }
  resourceDefinitions.set(def.name, def);
}

export function listResourceDefinitions(): ResourceDefinition[] {
  return [...resourceDefinitions.values()];
}

/**
 * Service errors that are a CALLER mistake, by their machine-readable `code`.
 *
 * A service throws these at a request that cannot be honoured — a deck
 * operation aimed at an uploaded file, an upload the slide policy will not take
 * — and without this every one of them came back as `internal` / "Internal
 * server error": an opaque 500 for something the caller could have fixed by
 * reading the sentence the service already wrote. The message is safe to
 * forward precisely because these are refusals rather than faults; they name a
 * rule, never an internal.
 *
 * Matched on `code` rather than `instanceof` on purpose. The alternative is
 * importing the error classes out of `@classmoji/services/slides`, which pulls
 * the deck engine (and cheerio) into this process's startup graph for the sake
 * of two string comparisons, and it would not survive an error arriving across
 * a boundary that reconstructs it structurally.
 */
const CALLER_ERROR_CODES = new Map<string, ToolErrorKind>([
  // A deck tool, or slide_update's deck-only toggles, aimed at a FILE/LINK.
  ['SLIDE_KIND_MISMATCH', 'invalid_params'],
  // An upload or a link the slide source policy refuses.
  ['SLIDE_SOURCE_REJECTED', 'invalid_params'],
  // A content-repo upload refused for its type, extension or name
  // (`FileRefusedError`), or for its size (`RepoFileTooLargeError`) — the
  // same refusals the HTTP routes answer 415/400/413.
  ['FILE_REFUSED', 'invalid_params'],
  ['REPO_FILE_TOO_LARGE', 'invalid_params'],
  // A repository upload the storage router sends to media (a Pro video, or a
  // file over the repository's cap on a classroom with media).
  ['USE_MEDIA', 'invalid_params'],
  // A page whose saved content.json exists but does not parse
  // (`PageContentFormatError`): the message names the file.
  ['PAGE_CONTENT_UNREADABLE', 'invalid_params'],
  // A page save adding a lexicon term mark that is no term of the page's
  // classroom (`PageTermNotInClassroomError`): nothing was written.
  ['UNKNOWN_TERM', 'invalid_params'],
  // Student repositories asked for in a classroom whose students need no git
  // account (`StudentsWithoutGitError`): its message says why.
  ['students_without_git', 'invalid_params'],
]);

/**
 * The first known caller-error code on the error or its `cause` chain.
 *
 * The chain is walked because a service may wrap — the same reasoning as
 * `hasErrorCode` in tools/slides.ts, which is what the tools themselves use for
 * codes they handle individually.
 */
function callerErrorOf(error: unknown): { kind: ToolErrorKind; code: string } | null {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') {
      const kind = CALLER_ERROR_CODES.get(code);
      if (kind) return { kind, code };
    }
    current = current.cause;
  }
  return null;
}

/**
 * Hand a tool's or resource's failure to the error reporter (Sentry when the
 * server started it; nothing otherwise). Reported: an unknown error, and a
 * ToolError of kind `internal` (its `cause` when it has one, so the report
 * points at the real failure; without one it is a refusal the code chose, sent
 * as a warning). Every other ToolError kind is an answer to the caller, not a
 * fault, and is never reported. Tags carry the surface's name, the kind and
 * the code only: never arguments, results, or the message of a caller error.
 */
export function reportSurfaceFailure(
  failure: unknown,
  surface: { kind: 'tool' | 'resource'; name: string }
): void {
  const tags = { [surface.kind]: surface.name };
  const reportSurface = `mcp.${surface.kind}`;
  if (failure instanceof ToolError) {
    if (failure.kind !== 'internal') return;
    reportError(failure.cause ?? failure, {
      surface: reportSurface,
      level: failure.cause === undefined ? 'warning' : 'error',
      tags: { ...tags, error_kind: 'internal', ...(failure.code ? { code: failure.code } : {}) },
    });
    return;
  }
  reportError(failure, { surface: reportSurface, tags: { ...tags, error_kind: 'unknown' } });
}

/** Serialize a caught error into a structured isError tool result (S5). */
function toErrorResult(error: unknown, toolName: string): ToolResult {
  // A service refusal carrying a known code is reported as the ToolError it
  // should have been, rather than swallowed as an internal fault.
  const caller = error instanceof ToolError ? null : callerErrorOf(error);
  const failure = caller
    ? new ToolError(caller.kind, (error as Error).message, caller.code)
    : error;

  reportSurfaceFailure(failure, { kind: 'tool', name: toolName });

  if (failure instanceof ToolError) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: failure.kind,
            ...(failure.code ? { code: failure.code } : {}),
            message: failure.message,
            ...(failure.data ?? {}),
          }),
        },
      ],
    };
  }
  // Unknown failure: log server-side, return a generic message (no internals).
  console.error(`[mcp] unhandled error in tool '${toolName}':`, error);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: 'internal', message: 'Internal server error' }),
      },
    ],
  };
}

/**
 * Tools and resources the Ask Moji client is never offered: its own owner
 * surfaces (`ask_moji_*`: usage, the feedback review, rated exchanges, the
 * owner's configuration). They read other people's questions, which must never
 * be copied into an Ask Moji conversation, whoever is asking. Enforced here, on
 * the server, at listing and again at call or read time, whatever the client
 * asks. A resource named in kebab case (`ask-moji-*`) counts too.
 */
export const ASK_MOJI_TOOL_PREFIX = 'ask_moji_';

/**
 * Account tools a course assistant has no business with: `billing_status`
 * reads the asker's own plan, card and receipt email; the classroom create
 * tools (`classroom_create_options`, `classroom_create`) and its import job's
 * (`import_job_get`, `import_job_retry`) act on the person's account and
 * classes as a whole; the LTI setup tools (`lti_*`) register installs and
 * unlink courses in the owner's name, and the LMS roster tools read and match
 * people's LMS identities (`lti_roster_*`, `lti_grade_sync_status`,
 * `lti_course_sync`); `roster_block_lift` lets a removed
 * student back in, the owner's own decision. All of them but `billing_status`
 * also refuse in their handlers (`refuseAgentOrViewAs`); `billing_status` is
 * kept from Ask Moji by this list alone.
 */
export const ASK_MOJI_HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  'billing_status',
  'classroom_create_options',
  'classroom_create',
  'import_job_get',
  'import_job_retry',
  'lti_connections_list',
  'lti_install_register',
  'lti_install_withdraw',
  'lti_course_unbind',
  'lti_roster_list',
  'lti_roster_match',
  'lti_course_sync',
  'lti_grade_sync_status',
  'lti_course_link_update',
  'lti_pairing_undo',
  'roster_block_lift',
]);

export function hiddenFromClient(name: string, viewer: Pick<Viewer, 'clientId'>): boolean {
  if (viewer.clientId !== ASK_MOJI_CLIENT_ID) return false;
  const normalized = name.replaceAll('-', '_');
  return normalized.startsWith(ASK_MOJI_TOOL_PREFIX) || ASK_MOJI_HIDDEN_TOOLS.has(normalized);
}

/**
 * The surfaces that name no classroom (`roles: null`) which a confined launch
 * session's token (an LMS learner's turn) may use: the identity ones, which
 * list its one classroom only (memberships.ts `visibleMemberships`). Every
 * other `roles: null` tool and resource acts on the person's account as a
 * whole (the feedback board, the plan, creating classes) and is refused it:
 * left out of the listing, and refused again at call or read time. A new
 * `roles: null` surface is refused until it is added here
 * (confinedSurfaces.manifest.test.ts lists them all).
 */
export const CONFINED_UNBOUND_SURFACES: ReadonlySet<string> = new Set([
  'whoami',
  'my_classrooms',
  'me',
]);

export function refusedToConfined(
  def: { name: string; roles: readonly Role[] | null },
  viewer: Pick<Viewer, 'confined'>
): boolean {
  return Boolean(viewer.confined) && def.roles === null && !CONFINED_UNBOUND_SURFACES.has(def.name);
}

/**
 * What a tool answers, without running, when its request is already gone (the
 * response has closed, or the SDK aborted the request). No client receives it.
 */
const REQUEST_CLOSED_RESULT: ToolResult = {
  isError: true,
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        error: 'cancelled',
        message: 'The request closed before the tool ran.',
      }),
    },
  ],
};

function wrapHandler(def: ToolDefinition<never>, viewer: Viewer, tracker?: HandlerTracker) {
  const run = runHandler(def, viewer);
  return async (
    args: Record<string, unknown>,
    ctx?: { mcpReq?: { signal?: AbortSignal } }
  ): Promise<ToolResult> => {
    // The SDK aborts a request's signal (ctx.mcpReq.signal) when its transport
    // closes; the tracker refuses once the response has closed. Either way
    // the answer could not be sent, so the tool does not run.
    if (ctx?.mcpReq?.signal?.aborted) return REQUEST_CLOSED_RESULT;
    if (tracker && !tracker.enter()) return REQUEST_CLOSED_RESULT;
    try {
      return await run(args);
    } finally {
      tracker?.exit();
    }
  };
}

function runHandler(def: ToolDefinition<never>, viewer: Viewer) {
  return async (args: Record<string, unknown>): Promise<ToolResult> => {
    // Outside the try, so a refusal after the classroom is resolved is
    // recorded in it (step 8).
    const ctx: ToolContext = { viewer };
    try {
      // 1. Scope and client (defense in depth — registration already filters
      //    both).
      if (!viewer.scopes.has(def.scope)) {
        throw new ToolError('forbidden', `Tool '${def.name}' requires the '${def.scope}' scope`);
      }
      if (hiddenFromClient(def.name, viewer)) {
        throw new ToolError('forbidden', `Tool '${def.name}' is not available to Ask Moji`);
      }
      if (refusedToConfined(def, viewer)) {
        throw new ToolError(
          'forbidden',
          `Tool '${def.name}' is not available in a class opened from an LMS`
        );
      }

      // 2. Rate limit (S6).
      if (!tryConsume(`${viewer.userId}:${def.name}`, def.rateLimit ?? DEFAULT_RATE_LIMIT)) {
        throw new ToolError('rate_limited', `Rate limit exceeded for '${def.name}' — retry later`);
      }

      // 3. Classroom + role resolution for classroom-bound tools.
      if (def.roles) {
        const classroomRef = args?.classroom;
        if (typeof classroomRef !== 'string') {
          throw new ToolError('invalid_params', "Missing required 'classroom' argument (org/slug)");
        }
        ctx.classroom = await resolveClassroomContext(viewer, classroomRef, {
          allowedRoles: def.roles,
        });

        // 4. Mutation gate for writes (non-owners mutate only when ACTIVE).
        //    Reader-state writes keep only the entry gate above.
        if (def.scope === 'write' && !def.readerState) {
          assertMutationAllowed({ status: ctx.classroom.status, role: ctx.classroom.role });
        }
      }

      let result = await (def.handler as ToolDefinition['handler'])(args, ctx);
      // 5. Record a staff read of student data (successful calls only).
      if (def.auditRead && !result.isError) {
        await auditRead(def.name, def.auditRead, args ?? {}, ctx);
      }
      // 6. A write whose change is saved but whose audit row is not: the
      //    normal answer, flagged, so the client neither reports a failure
      //    nor retries a change that already took effect. Never on a read.
      if (def.scope === 'write' && ctx.auditIncomplete && !result.isError) {
        result = withAuditIncomplete(result);
      }
      // 7. Class-zone renderings next to every timestamp (mcp/localTimes.ts).
      //    Classroom-bound tools only: without a classroom there is no zone.
      return ctx.classroom
        ? localizeToolResult(result, renderZone(ctx.classroom.effectiveTimezone))
        : result;
    } catch (error) {
      // 8. A refused call in a classroom is recorded (mcp/refusalAudit.ts);
      //    the answer below is the same whatever that write does.
      await recordRefusal(error, { surface: def.name, viewer, classroom: ctx.classroom });
      return toErrorResult(error, def.name);
    }
  };
}

// ─── Resource enforcement (mirrors the tool pipeline; steps 1–3 and the read
//     audit, no mutation gate — resources are read-only by construction) ──────

/** JSON-RPC error codes for resource-read failures (see ResourceDefinition doc). */
const RESOURCE_ERROR_CODES: Record<ToolErrorKind, number> = {
  invalid_params: ProtocolErrorCode.InvalidParams,
  // The MCP spec answers an unknown resource with -32602 (the SDK sends any
  // -32002 as -32602 too); data.kind still says 'not_found'.
  not_found: ProtocolErrorCode.InvalidParams,
  forbidden: -32003,
  rate_limited: -32005,
  internal: ProtocolErrorCode.InternalError,
};

/** Serialize a caught error into a ProtocolError (resources have no isError result). */
function toResourceError(error: unknown, resourceName: string): ProtocolError {
  if (error instanceof ProtocolError) return error;
  reportSurfaceFailure(error, { kind: 'resource', name: resourceName });
  if (error instanceof ToolError) {
    return new ProtocolError(RESOURCE_ERROR_CODES[error.kind], error.message, {
      kind: error.kind,
      ...(error.code ? { code: error.code } : {}),
      ...(error.data ?? {}),
    });
  }
  // Unknown failure: log server-side, return a generic message (no internals).
  console.error(`[mcp] unhandled error in resource '${resourceName}':`, error);
  return new ProtocolError(ProtocolErrorCode.InternalError, 'Internal server error');
}

/** Coerce SDK template variables (string | string[]) to plain strings. */
function normalizeVars(variables: Record<string, string | string[]>): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(variables)) {
    vars[key] = Array.isArray(value) ? (value[0] ?? '') : value;
  }
  return vars;
}

/** A resource URI's org variable, with an encoded nested group path decoded. */
export function decodeOrg(org: string): string {
  try {
    return decodeURIComponent(org);
  } catch {
    return org;
  }
}

function wrapResourceRead(def: ResourceDefinition, viewer: Viewer) {
  return async (uri: URL, variables: Record<string, string | string[]>) => {
    const ctx: ToolContext = { viewer };
    try {
      // 1. Scope and client (defense in depth — registration already filters
      //    both).
      if (!viewer.scopes.has(def.scope)) {
        throw new ToolError(
          'forbidden',
          `Resource '${def.name}' requires the '${def.scope}' scope`
        );
      }
      if (hiddenFromClient(def.name, viewer)) {
        throw new ToolError('forbidden', `Resource '${def.name}' is not available to Ask Moji`);
      }
      if (refusedToConfined(def, viewer)) {
        throw new ToolError(
          'forbidden',
          `Resource '${def.name}' is not available in a class opened from an LMS`
        );
      }

      // 2. Rate limit (S6 — reads are rate-limited too). Namespaced so a
      //    resource never shares a bucket with a same-named tool.
      if (
        !tryConsume(`${viewer.userId}:resource:${def.name}`, def.rateLimit ?? DEFAULT_RATE_LIMIT)
      ) {
        throw new ToolError('rate_limited', `Rate limit exceeded for '${def.name}' — retry later`);
      }

      const vars = normalizeVars(variables);

      // 3. Classroom + role resolution for classroom-bound resources.
      if (def.roles) {
        if (!vars.org || !vars.slug) {
          throw new ToolError('invalid_params', 'Resource URI must include org and slug segments');
        }
        // A Gitlab nested group's org (`school/dept`) is one URI segment, so
        // it arrives percent-encoded (`school%2Fdept`, as template.expand
        // writes it); the reference wants the path itself.
        ctx.classroom = await resolveClassroomContext(
          viewer,
          `${decodeOrg(vars.org)}/${vars.slug}`,
          {
            allowedRoles: def.roles,
          }
        );
      }

      const raw = await def.handler(vars, ctx, uri);
      // 4. Record a staff read of student data, as the tools do.
      if (def.auditRead) await auditRead(def.name, def.auditRead, vars, ctx);
      // Same class-zone renderings the tools get, so a mirror tool and its
      // resource keep returning the same document.
      const payload = ctx.classroom
        ? localizePayload(raw, renderZone(ctx.classroom.effectiveTimezone))
        : raw;
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: def.mimeType ?? 'application/json',
            text: jsonText(payload),
          },
        ],
      };
    } catch (error) {
      // A refused read in a classroom is recorded, as a tool's is.
      await recordRefusal(error, { surface: def.name, viewer, classroom: ctx.classroom });
      throw toResourceError(error, def.name);
    }
  };
}

/**
 * Build a resources/list callback for a classroom-bound resource: expand the
 * template once per classroom where the viewer holds a satisfying role and
 * may enter (UNPUBLISHED blocks non-owners). A role above the viewer's role
 * ceiling (Ask Moji) does not count, matching what a read of the URI resolves.
 * Only templates whose variables are exactly {org}/{slug} are listable; others
 * return no list callback.
 * `fetchMemberships` is memoized per request-server so a resources/list call
 * costs one membership query total, not one per registered template.
 */
type MembershipListing = Awaited<ReturnType<typeof ClassmojiService.classroom.findByUserId>>;

function makeListCallback(
  def: ResourceDefinition,
  template: UriTemplate,
  fetchMemberships: () => Promise<MembershipListing>,
  roleCeiling: Role | null | undefined
) {
  if (!def.roles) return undefined;
  if (template.variableNames.some(name => name !== 'org' && name !== 'slug')) return undefined;
  const roles = def.roles;
  return async () => {
    const classrooms = await fetchMemberships();
    const seen = new Set<string>();
    const resources = [];
    for (const classroom of classrooms) {
      const role = classroom.membership.role;
      if (!roles.includes(role)) continue;
      if (!withinRoleCeiling(role, roleCeiling)) continue;
      if (!canEnterClassroom({ status: classroom.status, role })) continue;
      if (seen.has(classroom.id)) continue; // multi-role users: one URI per classroom
      seen.add(classroom.id);
      const org = classroom.git_organization?.login;
      if (!org) continue;
      resources.push({
        uri: template.expand({ org, slug: classroom.slug }),
        name: `${def.name}: ${org}/${classroom.slug}`,
        description: def.description,
        mimeType: def.mimeType ?? 'application/json',
      });
    }
    return { resources };
  };
}

/**
 * Translate a tool's declared scope + `annotations` into the MCP
 * `ToolAnnotations` hint block (readOnlyHint/destructiveHint/idempotentHint/
 * openWorldHint). `readOnlyHint` comes straight from `scope`, so the read/write
 * split we already enforce is the single source of truth for the hint too.
 * destructiveHint/idempotentHint are only meaningful for writes (per the MCP
 * spec) and are omitted for reads. destructiveHint defaults to `true` for a
 * write that declares no annotation — the safety-biased default.
 */
export function toolAnnotations(def: ToolDefinition<never>): {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
} {
  const openWorldHint = def.annotations?.openWorld ?? false;
  if (def.scope === 'read') {
    return { readOnlyHint: true, openWorldHint };
  }
  return {
    readOnlyHint: false,
    destructiveHint: def.annotations?.destructive ?? true,
    idempotentHint: def.annotations?.idempotent ?? false,
    openWorldHint,
  };
}

/**
 * Build a per-request McpServer bound to the authenticated viewer
 * (locked decision 3: stateless — new server + transport per request).
 * Tools/resources whose scope the token was not granted are not registered at
 * all, so tools/list + resources/list only ever show what the token can
 * actually call (S7). Neither are the tools and resources hidden from the
 * token's client (`hiddenFromClient`).
 */
/**
 * Server-level guidance every MCP client sees at initialize — including the
 * Claude.ai connector, which reads deadlines through many tools (quizzes,
 * forms, grades) whose descriptions do not each repeat the date rule.
 */
export const SERVER_INSTRUCTIONS =
  "Dates: quote the `<field>_local` values (already in the classroom's time zone, with " +
  "weekday) and compare against `now_local` for 'today'/'tonight'/'this week'. Never state a " +
  'raw UTC clock time to a user as if it were local.';

/**
 * The schema each tool's input is registered with: `toolArguments(shape)`
 * (strict: an undeclared key is refused), behind a Standard Schema that
 * reports a bounded set of issues and publishes its JSON Schema built once
 * (toolInputSchema.ts). Built once per tool and shared, read-only, by every
 * request's server; an empty shape too.
 */
const inputSchemas = new Map<string, ToolInputSchema>();

function inputSchemaFor(def: ToolDefinition<never>): ToolInputSchema {
  let schema = inputSchemas.get(def.name);
  if (!schema) {
    schema = toolInputSchema(def.inputSchema);
    inputSchemas.set(def.name, schema);
  }
  return schema;
}

/**
 * One request's server. `tracker` (routes/mcp.ts) counts the tool handlers the
 * request runs, so its in-flight reservation is held until they return.
 */
export function buildMcpServer(viewer: Viewer, tracker?: HandlerTracker): McpServer {
  // MAX_TOOL_INPUT_ELEMENTS is applied first by the route (routes/mcp.ts),
  // which answers over-limit calls before they get here; the SDK's own check
  // stays as a second line for any path that reaches the server directly.
  const server = new McpServer(
    { name: 'classmoji-mcp', version: '0.1.0' },
    { instructions: SERVER_INSTRUCTIONS, maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS }
  );
  for (const def of toolDefinitions.values()) {
    if (!viewer.scopes.has(def.scope)) continue;
    if (hiddenFromClient(def.name, viewer)) continue;
    if (refusedToConfined(def, viewer)) continue;
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: inputSchemaFor(def),
        annotations: { title: def.title, ...toolAnnotations(def) },
      },
      wrapHandler(def, viewer, tracker) as never
    );
  }

  // Memoized membership fetch shared by every template's list callback.
  let membershipsPromise: Promise<MembershipListing> | null = null;
  const fetchMemberships = () => {
    // A confined launch session's token lists its one classroom only.
    membershipsPromise ??= ClassmojiService.classroom
      .findByUserId(viewer.userId)
      .then(rows => visibleMemberships(rows, viewer.confined));
    return membershipsPromise;
  };

  for (const def of resourceDefinitions.values()) {
    if (!viewer.scopes.has(def.scope)) continue;
    if (hiddenFromClient(def.name, viewer)) continue;
    if (refusedToConfined(def, viewer)) continue;
    const metadata = {
      title: def.title,
      description: def.description,
      mimeType: def.mimeType ?? 'application/json',
    };
    const read = wrapResourceRead(def, viewer);
    if (!UriTemplate.isTemplate(def.uriTemplate)) {
      // Static URI (identity/bootstrap resources like classmoji://me).
      server.registerResource(def.name, def.uriTemplate, metadata, (uri: URL) => read(uri, {}));
    } else {
      const template = new UriTemplate(def.uriTemplate);
      server.registerResource(
        def.name,
        new ResourceTemplate(def.uriTemplate, {
          list: makeListCallback(def, template, fetchMemberships, viewer.roleCeiling),
        }),
        metadata,
        (uri: URL, variables: Record<string, string | string[]>) => read(uri, variables)
      );
    }
  }
  return server;
}
