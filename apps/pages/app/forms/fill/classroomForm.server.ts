import { requiresResolvedContext, type FormField } from '@classmoji/services/form-contract';
import {
  learnerNamerFor,
  nameReviewTarget,
  nameRosterOptions,
  nameSnapshotTargets,
  type LearnerNamer,
} from '@classmoji/services/learner-name';

import { GIT_IDENTITY } from '@classmoji/database';
import { displayUsername, gitAccount } from '@classmoji/utils';
import { ClassmojiService, getAuthSession, prisma } from '~/utils/db.server.ts';
import { sessionReadFailed } from '~/utils/sessionRead.server.ts';
import { findClassroomRole } from '~/utils/classroomRole.server.ts';
import { confinementOf, sessionInClassroom, type ReaderConfinement } from '~/utils/confined.ts';
import type { ReviewTarget } from '~/components/forms/FormRenderer.tsx';
import {
  classroomIdentityPlan,
  visibleClassroomFields,
  type ClassroomIdentity,
} from '~/components/forms/answerCoerce.ts';
import type { CanvasTheme, PublicFormSummary } from './publicForm.server.ts';

/**
 * Resolving a CLASSROOM form for a signed-in member — the classroom half of
 * what `publicForm.server.ts` does for a stranger, and the only module in the
 * fill subtree that is allowed to know a roster exists.
 *
 * ── The isolation invariant ────────────────────────────────────────────────
 * A member sees their OWN response and nothing else, ever. That is enforced in
 * one place and one way: `findOwnResponse(formId, userId)` where `userId` comes
 * from `getAuthSession`. No route param, query string, or request body reaches
 * that call — not as a fallback, not as an override. A response id posted by a
 * client is not rejected here, it is never read, which is the version of the
 * rule that cannot be got around by finding a code path someone forgot to
 * validate.
 *
 * ── Why the write path calls this too ──────────────────────────────────────
 * Exactly as on the public side: the action re-derives everything the loader
 * derived, from the session, so a form that closed, filled up, republished, or
 * a member who was removed from the roster between page load and click is
 * refused on the way in. The page's own belief about what it was rendering is
 * never an input.
 *
 * ── Identity ───────────────────────────────────────────────────────────────
 * `name` and `email` come from the account. Where the DEFINITION also asks for
 * them (a preset written for a public link), those questions are removed from
 * what the renderer gets and answered server-side — see `classroomIdentityPlan`
 * for the rule and for the one case where a question stays visible.
 */

/** The identity a member fills a form under, taken from their account. */
interface SessionMember {
  userId: string;
  name: string;
  email: string;
  /** An LMS learner's confined session: a STUDENT of this classroom only. */
  confined: ReaderConfinement | null;
}

/**
 * What the page knows about one `repeat_group` after Tier-2 resolution.
 *
 * The TARGETS are client-safe and deliberately so: a peer review is a form
 * whose questions are "what about Sam" — the names are the questions. What does
 * NOT cross is anything about the reviews themselves, which is why this carries
 * an identity and nothing else.
 */
export interface ReviewGroupView {
  fieldId: string;
  label: string;
  state: 'OK' | 'SOLO_TEAM' | 'NO_TEAM' | 'TEAM_UNTAGGED' | 'AMBIGUOUS_TEAM';
  /** TEAM_UNTAGGED only — which of the three ways it happened. */
  detail?: string;
  teamName?: string | null;
  /** AMBIGUOUS_TEAM only — the sets that collided, so the fix is obvious. */
  teamNames?: string[];
  targets: ReviewTarget[];
}

/** One of the person's own submitted responses, as the MANY list shows it. */
export interface OwnResponseSummary {
  id: string;
  /** ISO. */
  submittedAt: string;
}

/**
 * One earlier response on a MANY form, opened read-only (`?response=<id>`).
 * Rendered against the revision it was filled against, like a recorded one.
 */
export interface OwnResponseView extends OwnResponseSummary {
  /** Its place among the person's responses, counted from the first one sent. */
  number: number;
  /** The questions of the revision it answered, identity questions removed. */
  fields: FormField[];
  answers: Record<string, unknown>;
  /** Its own Tier-2 snapshot, teammates' emails removed. */
  resolvedContext: unknown;
  /** Filled against an older revision than the current one. */
  revisionChanged: boolean;
}

export type ClassroomFormLoad =
  | { view: 'signin'; theme: CanvasTheme; classroomName: string; loginUrl: string }
  | {
      view: 'not-member';
      theme: CanvasTheme;
      classroomName: string;
      /** The account they are signed in as, so they can tell it is the wrong one. */
      signedInAs: string;
      loginUrl: string;
    }
  | {
      view: 'no-account-email';
      theme: CanvasTheme;
      classroomName: string;
      form: PublicFormSummary;
    }
  | { view: 'closed'; theme: CanvasTheme; classroomName: string; form: PublicFormSummary }
  | {
      view: 'classroom-fill';
      theme: CanvasTheme;
      classroomName: string;
      form: PublicFormSummary;
      revisionId: string;
      /** The questions to render — identity questions already removed. */
      fields: FormField[];
      identity: ClassroomIdentity;
      /** Their draft, or their submitted answers when re-visiting. */
      storedAnswers: Record<string, unknown> | null;
      /** True when `storedAnswers` came from a DRAFT (show "we brought it back"). */
      restoredDraft: boolean;
      /**
       * The response's own Tier-2 snapshot, for the read-only view of a
       * recorded peer review: the names it shows are the ones the reviewer
       * saw, not whoever is on the team today.
       */
      resolvedContext: unknown;
      /**
       * The form was republished after this person answered. Their answers key
       * to questions that are no longer the current ones, so a fillable page
       * starts empty and says why.
       */
      revisionChanged: boolean;
      /**
       * `fill` — nothing recorded yet; on a MANY form, a NEW response.
       * `update` — recorded, and the form still allows a replacement.
       * `recorded` — recorded and final (single-response form, or shut).
       * `listed` — MANY only: the form takes no new response (closed, or its
       *   cap is full), and the person's earlier responses are all there is.
       */
      mode: 'fill' | 'update' | 'recorded' | 'listed';
      /** The form takes several responses per person (MANY). */
      many: boolean;
      /**
       * MANY only: the person's submitted responses, newest first, the newest
       * `OWN_RESPONSES_LIST_MAX` of them. Ids and times, never answers: one is
       * read in full only when opened. Empty on every other form.
       */
      ownResponses: OwnResponseSummary[];
      /**
       * MANY only: how many responses the person has sent, exactly, listed or
       * not. What the list numbers from, and what an autosave reports back as
       * the responses its page knew of. 0 on every other form.
       */
      ownResponseCount: number;
      /** `listed` only: why no new response can start. */
      notAccepting: 'closed' | 'full' | null;
      /** MANY only: the earlier response named by `?response=<id>`. */
      viewing: OwnResponseView | null;
      /**
       * Tier-2 resolution, one entry per `repeat_group` in the current
       * definition. Empty for every form that has none, which is almost all of
       * them — the resolver runs no queries in that case.
       */
      reviewGroups: ReviewGroupView[];
      /**
       * The first group whose state cannot be filled in (no team, an untagged
       * team, more than one team). When set the page renders an explanation
       * INSTEAD of the form: a peer review whose team could not be worked out
       * is not a form with a broken field, it is a form that cannot be answered.
       */
      reviewBlocked: ReviewGroupView | null;
      /** `{ [groupId]: targets }` — the renderer's schema context. */
      reviewTargets: Record<string, ReviewTarget[]>;
      /**
       * SERVER ONLY. The route loader strips this before answering, because a
       * loader's return value is shipped to the browser and none of it is the
       * browser's business. The ACTION gets its own copy by calling this
       * function again, from the session — never from what the page sends back.
       */
      server: {
        userId: string;
        classroomId: string;
        /** `{ [fieldId]: value }` written over the client's answers at submit. */
        injected: Record<string, string>;
      };
    };

/**
 * The form row this module reads — DERIVED from the query that produces it, not
 * declared alongside it.
 *
 * A hand-written interface here would have to be asserted at the call site, and
 * the day `findBySlug`'s select stopped returning `responses_per_person` the compiler
 * would say nothing: the field would read `undefined`, `mode` would settle on
 * `recorded`, the cap would never be checked, and every symptom would look like
 * a logic bug somewhere else.
 */
export type ClassroomFormRow = NonNullable<
  Awaited<ReturnType<typeof ClassmojiService.form.findBySlug>>
>;

/**
 * The account behind a request, or null when there is no usable session.
 *
 * `email` may be empty, and the caller decides what that means AFTER it has
 * checked membership — a response row requires an address (it is how a filler
 * is addressed in the staff table and in a confirmation mail), but saying so
 * names the form, and a non-member must not be told the form's name whatever
 * else is wrong with their account.
 */
async function sessionAccount(
  request: Request,
  classroomId: string
): Promise<SessionMember | null> {
  // An LMS learner's confined session fills its own classroom's forms as a
  // STUDENT; on another classroom's form it is no session at all.
  const session = sessionInClassroom(
    await getAuthSession(request, { allowConfined: true }).catch(sessionReadFailed),
    classroomId
  );
  const userId = session?.userId;
  if (!userId) return null;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, email: true, ...GIT_IDENTITY },
  });
  if (!user) return null;

  return {
    userId: user.id,
    name: (user.name || displayUsername(user) || '').trim(),
    email: (user.email || gitAccount(user)?.email || '').trim(),
    confined: confinementOf(session),
  };
}

/**
 * A stored Tier-2 snapshot as this member's page shows it: names for the
 * namer's viewer, and each target's login withheld wherever their name is
 * shortened. A snapshot records who was on the team then, not now, so no
 * entry counts as a teammate here.
 */
function snapshotForViewer(snapshot: unknown, namer: LearnerNamer): unknown {
  const named = nameSnapshotTargets(ClassmojiService.formTeam.withoutTargetEmails(snapshot), namer);
  if (!named || typeof named !== 'object') return named;
  const context = named as { targets?: unknown };
  if (!context.targets || typeof context.targets !== 'object') return named;
  const targets: Record<string, unknown> = {};
  for (const [groupId, value] of Object.entries(context.targets as Record<string, unknown>)) {
    targets[groupId] = Array.isArray(value)
      ? value.map(entry => {
          if (!entry || typeof entry !== 'object') return entry;
          const row = entry as { user_id?: unknown; login?: unknown };
          if (!('login' in row)) return entry;
          const login = typeof row.login === 'string' ? row.login : null;
          const userId = typeof row.user_id === 'string' ? row.user_id : null;
          return { ...entry, login: namer.login(userId, login) };
        })
      : value;
  }
  return { ...context, targets };
}

/**
 * Resolve a CLASSROOM form for whoever is asking.
 *
 * Called only from `loadPublicForm`'s CLASSROOM branch, which has already
 * resolved the classroom, its theme, and the form, and has already 404'd a
 * DRAFT. The order of the checks below is the same disclosure decision the
 * public path documents: membership is answered before status, so a stranger
 * never learns whether a members-only form is open.
 */
export async function resolveClassroomForm({
  classroom,
  form,
  theme,
  classroomName,
  request,
  loginUrl,
  viewResponseId = null,
}: {
  classroom: { id: string };
  form: ClassroomFormRow;
  theme: CanvasTheme;
  classroomName: string;
  request: Request;
  loginUrl: string;
  /**
   * `?response=<id>` from the page address: one earlier response to show
   * read-only. Read on a MANY form only, and only through a query scoped to
   * this form and the session user.
   */
  viewResponseId?: string | null;
}): Promise<ClassroomFormLoad> {
  const summary: PublicFormSummary = {
    id: form.id,
    title: form.title,
    description: form.description,
  };

  const account = await sessionAccount(request, classroom.id);
  if (!account) return { view: 'signin', theme, classroomName, loginUrl };

  // ANY member role may fill — a TA answering a planning survey is filling in a
  // form, not administering one. Staff are members too.
  //
  // Checked BEFORE the account's own problems (a missing email address), because
  // the no-email view names the form and the not-member view does not. Deciding
  // them the other way round would hand a members-only form's title to a
  // non-member who happens to have an incomplete account.
  const role = await findClassroomRole({
    userId: account.userId,
    classroomId: classroom.id,
    confined: account.confined,
  });

  if (!role) {
    /**
     * A DIFFERENT state from the anonymous interstitial, on purpose.
     *
     * The committed public path answers both with "sign in" because telling a
     * stranger "you are signed in but not on this roster" would confirm a
     * members-only form exists. But this person is already being told the
     * classroom's name by that very interstitial — so the extra sentence
     * discloses nothing new, and withholding it produces the genuinely bad
     * outcome: a sign-in loop for someone who is already signed in and whose
     * real problem is the account they used.
     *
     * The form's title and description are still withheld.
     */
    return {
      view: 'not-member',
      theme,
      classroomName,
      // The login, when there is no address to name — the point is to identify
      // the account they used, and "(no email on this account)" would not.
      signedInAs: account.email || account.name || 'this account',
      loginUrl,
    };
  }

  // A member with no address at all. A response row is filed under one, and
  // storing `''` to get past the type would put a row in the staff table that
  // nothing downstream can address.
  if (!account.email) {
    return { view: 'no-account-email', theme, classroomName, form: summary };
  }
  const member = account;

  if (!form.current_revision_id) {
    return { view: 'closed', theme, classroomName, form: summary };
  }

  const revision = await ClassmojiService.form.getCurrentRevision(form.id);
  if (!revision) return { view: 'closed', theme, classroomName, form: summary };

  /**
   * MANY: every submit is a new response, so the page is never about one row.
   * What it fills is a NEW response, prefilled from the person's DRAFT only,
   * and their submitted responses are a list beside it. Nothing below reads an
   * earlier response as `own`: prefilling one would put a finished response's
   * answers into the next, and its snapshot would decide the next one's
   * departed teammates.
   */
  const many = form.responses_per_person === 'MANY';

  /**
   * Their own row, by session id. Read BEFORE the accepting/cap decision,
   * because a member who is already inside the cap must still be able to see
   * (and, on a resubmittable form, change) what they submitted after the form
   * fills up — the same rule `confirmSubmission` applies to an already-verified
   * public response. On a MANY form that row is the draft, and the responses
   * come as their own list.
   */
  const [own, ownList] = many
    ? await Promise.all([
        ClassmojiService.formResponse.findOwnDraft(form.id, member.userId),
        ClassmojiService.formResponse.listOwnResponseSummaries(form.id, member.userId),
      ])
    : [
        await ClassmojiService.formResponse.findOwnResponse(form.id, member.userId),
        { total: 0, responses: [] },
      ];
  const submitted = many ? ownList.total > 0 : own?.submission_state === 'SUBMITTED';

  const accepting =
    form.status === 'OPEN' && !(form.closes_at && form.closes_at.getTime() <= Date.now());

  // On a MANY form the cap is checked whether or not this person has answered
  // before: each response takes a slot of its own, the next one included.
  let capFull = false;
  if (accepting && (many || !submitted) && form.response_cap !== null) {
    const verified = await prisma.formResponse.count({
      where: { form_id: form.id, submission_state: 'SUBMITTED', verified_at: { not: null } },
    });
    capFull = verified >= form.response_cap;
  }

  if (!submitted && (!accepting || capFull)) {
    return { view: 'closed', theme, classroomName, form: summary };
  }

  const identity: ClassroomIdentity = { name: member.name, email: member.email };

  // Other learners' names on this page (roster options, teammates to review)
  // as this member gets them: shortened for a learner when the classroom shows
  // first names and initials; teaching staff and the member's own name in full.
  // A confined session names as the STUDENT it is here, whatever its rows say.
  const namer = await learnerNamerFor({
    classroomId: classroom.id,
    viewerId: member.userId,
    ...(member.confined ? { viewerRole: role } : {}),
  });

  const mode: 'fill' | 'update' | 'recorded' | 'listed' = many
    ? accepting && !capFull
      ? 'fill'
      : 'listed'
    : !submitted
      ? 'fill'
      : accepting && form.responses_per_person === 'REPLACE'
        ? 'update'
        : 'recorded';

  /**
   * One earlier response, opened read-only. The id is the page's own query
   * string, so the read is what makes it safe: `findOwnSubmittedResponse`
   * matches the id AND this form AND the session user, and anything else —
   * somebody else's response, another form's, a draft — is the same 404 as an
   * id that never existed.
   */
  let viewing: OwnResponseView | null = null;
  if (many && viewResponseId) {
    const row = await ClassmojiService.formResponse.findOwnSubmittedResponse(
      form.id,
      member.userId,
      viewResponseId
    );
    if (!row) throw new Response('Response not found', { status: 404 });
    // Scoped to the form as well as the id, for the reason `displayRevision`
    // below gives.
    const answered =
      (await prisma.formRevision.findFirst({ where: { id: row.revision_id, form_id: form.id } })) ??
      revision;
    const answeredFields = ClassmojiService.form.fieldsOf(answered.fields);
    // Numbered from the list when it is there, else counted: the list holds
    // only the newest responses.
    const listed = ownList.responses.findIndex(response => response.id === row.id);
    viewing = {
      id: row.id,
      number:
        listed >= 0
          ? ownList.total - listed
          : await ClassmojiService.formResponse.ownResponseNumber(form.id, member.userId, row),
      submittedAt: row.submitted_at.toISOString(),
      fields: await nameRosterOptions(
        visibleClassroomFields(answeredFields, classroomIdentityPlan(answeredFields, identity)),
        namer
      ),
      answers: (row.answers ?? {}) as Record<string, unknown>,
      resolvedContext: snapshotForViewer(row.resolved_context ?? null, namer),
      revisionChanged: answered.id !== revision.id,
    };
  }

  // On a MANY form `own` is the draft, so this says the DRAFT was started on
  // an older revision; with no new response to fill, there is nothing to say.
  const revisionChanged = Boolean(own && own.revision_id !== revision.id && mode !== 'listed');

  /**
   * Which revision this page RENDERS.
   *
   * A final response is rendered against the revision it was filled against —
   * those are the questions it answers, and showing them against a newer
   * definition would print an answer under a question nobody was asked. A
   * fillable page is always the current revision, because that is what a new
   * submission has to satisfy.
   */
  const displayRevision =
    mode === 'recorded' && revisionChanged && own
      ? // Scoped to the form, not just to the revision id. The id is
        // server-derived (it came off a row already scoped to this form and
        // this user), so this cannot currently resolve elsewhere — and the
        // argument this module makes everywhere else is that a read is safe
        // because the query cannot reach the wrong row, not because the caller
        // was careful.
        ((await prisma.formRevision.findFirst({
          where: { id: own.revision_id, form_id: form.id },
        })) ?? revision)
      : revision;

  // The plan the ACTION will apply, keyed to the current definition — the one a
  // submission is written against. When the page is showing an older revision
  // it is read-only, so that plan is only ever used to decide what to display.
  const currentPlan = classroomIdentityPlan(
    ClassmojiService.form.fieldsOf(revision.fields),
    identity
  );

  const displayFields = ClassmojiService.form.fieldsOf(displayRevision.fields);
  const displayPlan =
    displayRevision.id === revision.id
      ? currentPlan
      : classroomIdentityPlan(displayFields, identity);

  // Answers written against an OLDER revision are never poured into a FILLABLE
  // form: the questions have changed, and prefilling across that boundary is
  // how a person ends up submitting something they never read.
  //
  // Nothing is shipped for a page that renders neither: a MANY form taking no
  // new response, or one showing an earlier response instead of the form.
  const fillable = (mode === 'fill' || mode === 'update') && !viewing;
  const showStored = Boolean(own && (mode === 'recorded' || (fillable && !revisionChanged)));

  /**
   * ── Tier-2: who does this person review ──────────────────────────────────
   *
   * Only for a page that will be FILLED. A recorded response is rendered from
   * its own `resolved_context` snapshot, which is the team as it was when the
   * review was written — re-resolving there would relabel a finished review
   * with today's roster.
   *
   * Resolved against the CURRENT revision's fields, because that is what a
   * submit is validated against. On a MANY form `own` is the draft, so the
   * departed teammates a new response carries are the draft's, never an
   * earlier response's.
   */
  const currentFields = ClassmojiService.form.fieldsOf(revision.fields);
  const reviewGroups: ReviewGroupView[] = [];
  const reviewTargets: Record<string, ReviewTarget[]> = {};

  if (fillable && requiresResolvedContext(currentFields)) {
    const resolutions = await ClassmojiService.formTeam.resolveRepeatGroups({
      classroomId: classroom.id,
      userId: member.userId,
      fields: currentFields,
    });
    // Teammates this response already holds a review for who are no longer on
    // the team. They get no card, and their answers ride along untouched — see
    // `ReviewTarget.optional`. Read from the row's own SERVER-written snapshot,
    // never from anything the browser sends.
    const prior = ClassmojiService.formTeam.priorTargets(own?.resolved_context);

    for (const group of currentFields.filter(field => field.type === 'repeat_group')) {
      const resolution = resolutions[group.id];
      if (!resolution) continue;

      // Live targets are the member's own team (the resolver reads the team
      // they are on), so each is a teammate and keeps their login; a departed
      // one is not, and keeps it only where their name is not shortened.
      const live: ReviewTarget[] = resolution.targets.map(target =>
        nameReviewTarget(
          {
            user_id: target.user_id,
            name: target.name,
            login: namer.login(target.user_id, target.login, { teammate: true }),
          },
          namer
        )
      );
      const liveIds = new Set(live.map(target => target.user_id));
      const departed: ReviewTarget[] = (prior[group.id] ?? [])
        .filter(target => !liveIds.has(target.user_id))
        .map(target =>
          nameReviewTarget(
            {
              user_id: target.user_id,
              name: target.name,
              login: namer.login(target.user_id, target.login),
              optional: true,
            },
            namer
          )
        );

      reviewTargets[group.id] = [...live, ...departed];
      reviewGroups.push({
        fieldId: group.id,
        label: String(group.label ?? 'Review each teammate'),
        state: resolution.state,
        ...(resolution.state === 'TEAM_UNTAGGED' ? { detail: resolution.detail } : {}),
        ...('team' in resolution ? { teamName: resolution.team.name } : {}),
        ...(resolution.state === 'AMBIGUOUS_TEAM' ? { teamNames: resolution.teamNames } : {}),
        targets: reviewTargets[group.id],
      });
    }
  }

  const reviewBlocked =
    reviewGroups.find(group => ClassmojiService.formTeam.isBlockingRepeatState(group.state)) ??
    null;

  return {
    view: 'classroom-fill',
    theme,
    classroomName,
    form: summary,
    // Always the CURRENT revision id: it is what a submit is checked against,
    // and offering the old one would fail every staleness check.
    revisionId: revision.id,
    fields: await nameRosterOptions(visibleClassroomFields(displayFields, displayPlan), namer),
    identity,
    storedAnswers: showStored ? (own?.answers as Record<string, unknown>) : null,
    // Names only. The stored snapshot keeps every teammate's EMAIL so the staff
    // CSV can still identify a reviewee who has left the course; this page
    // renders `name` and nothing else, so shipping those addresses into a
    // member's browser would hand them a list the UI has no use for — and one
    // the course never offered them.
    resolvedContext: showStored ? snapshotForViewer(own?.resolved_context ?? null, namer) : null,
    // On a MANY form `own` is only ever the draft, and earlier responses do not
    // make it any less one.
    restoredDraft: Boolean(own && (many ? fillable : !submitted) && !revisionChanged),
    revisionChanged,
    mode,
    many,
    ownResponses: ownList.responses.map(row => ({
      id: row.id,
      submittedAt: row.submitted_at.toISOString(),
    })),
    ownResponseCount: ownList.total,
    notAccepting: mode === 'listed' ? (accepting ? 'full' : 'closed') : null,
    viewing,
    reviewGroups,
    reviewBlocked,
    reviewTargets,
    server: {
      userId: member.userId,
      classroomId: classroom.id,
      injected: currentPlan.injected,
    },
  };
}
