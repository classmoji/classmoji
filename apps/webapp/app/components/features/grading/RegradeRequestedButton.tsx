import { useEffect, useRef, useState } from 'react';
import { ConfigProvider, Drawer, theme, Button } from 'antd';
import { IconCheck, IconGhost, IconX } from '@tabler/icons-react';

import { useDarkMode, useGlobalFetcher, useUser } from '~/hooks';
import useStore from '~/store';
import Emoji from '~/components/ui/display/Emoji';
import RegradeBox from './RegradeBox';
import RegradeSubmissionSummary from './RegradeSubmissionSummary';
import SubmissionGradeSection from './SubmissionGradeSection';
import type { SubmissionDetailData } from './SubmissionDetail';

type DetailState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; data: SubmissionDetailData & { canMutate: boolean } };

/** Same "text, not a box" style as the Repo column's "Show analytics" (see SubmissionsTable.tsx): amber while open ("needs a look"); once resolved, the exact same ink-1 as "Show analytics" itself, to say no further action is needed. */
const linkClass = (open: boolean) =>
  `text-xs font-medium hover:underline underline-offset-2 cursor-pointer ${
    open ? 'text-amber-ink' : 'text-ink-1'
  }`;

export interface RegradeRequestedButtonProps {
  /** The `GitRepoAssignment` id: `/api/submission-panel` reads everything else by it. */
  submissionId: string;
  /** Whether the row's regrade request is still open: picks the idle label ("Resolve regrade" / "Regrade resolved") before the drawer has ever fetched its own detail. */
  open: boolean;
  /** The student or team's display name, for the drawer's title. */
  name: string;
  /** Shown under the name when this table spans several assignments (the grading queue); omitted where the page already names the assignment. */
  assignmentTitle?: string;
  /** For the drawer's grade picker: the classroom's emoji-to-score mapping, the table's own. */
  emojiMappings: Record<string, unknown>;
  /**
   * Replaces the default "Resolve regrade" / "Regrade resolved" text-link
   * trigger with a caller-built one (e.g. the Regrade/Resubmit tab's own
   * Actions-column button) — the drawer itself, and everything that opens
   * it, stay exactly the same; only the clickable entry point's look
   * changes. Called with the function that opens the drawer.
   */
  trigger?: (open: () => void) => React.ReactNode;
}

/**
 * Beneath a repo assignment's grade, on the per-assignment grading page and
 * the grading queue: a "Resolve regrade" (open) or "Regrade resolved"
 * (resolved) link, in the Grade cell's caption (CenteredCell's `extra`), the
 * same text-link style as the Repo column's "Show analytics". Clicking it
 * fetches the submission's detail from `/api/submission-panel` and opens a
 * drawer with a light Submission summary (Repo, Issue, Feedback — the row
 * the grader clicked already says which student and assignment this is, so
 * the gradebook's fuller facts, status and autograding stay out), the shared
 * `RegradeBox` (read-only once resolved), and the shared Grade section — the
 * same two shared components the gradebook's own panel uses, not a thinner
 * copy of them. While the request is still open and the gate allows it, the
 * drawer's own footer carries Deny/Approve, closing the drawer once the
 * resolution completes. The picker here opens blank — not pre-selecting
 * whatever the grade already is, which the Grade section's own history above
 * it shows regardless — so a click is a fresh pick for this decision, not an
 * edit of the existing grade; several emojis can be stacked, a click adds or
 * removes just that one, the same as grading immediately allows. What a pick
 * replaces is this regrade's own prior grade (every row recorded before the
 * request was filed, whoever gave it — the grader resolving it and the one
 * who gave the original pick are often the same person, but never assumed
 * to be), not only whatever the viewer resolving it happens to already have
 * of their own: a regrade answers "what should the grade be now" for the
 * whole submission. Nothing posts until Approve or Deny, though: picks made
 * here while that decision is still pending are staged, reaching the server
 * only as part of that submit (replaying whatever adds and removes it takes
 * to turn the prior grades into the staged set, in order, then resolving),
 * so closing the drawer first (or a pick never getting resolved) leaves the
 * stored grade(s) exactly as they were, the same as the reply draft
 * `RegradeBox` already held back this way. The two must agree
 * with each other too — Deny only keeps the set as it was, Approve only
 * changes it — so a pick that contradicts the button just clicked (a new set
 * staged then Deny, or Approve with nothing staged, or with a staged set
 * that happens to match the real one) is refused in place: an amber line
 * under the picker says which, the drawer stays open, and nothing is sent
 * until the grader squares the two up.
 *
 * Once the regrade is resolved, the Grade section's own picker is gone too
 * (`readOnly`): the drawer becomes a fixed record of that decision — what
 * the grade was, what it is now, who decided and when — not a second place
 * to keep grading from. Changing the grade further, which is always
 * allowed, happens through the normal picker elsewhere (the gradebook's own
 * panel), unconnected to any regrade's own lifecycle.
 *
 * Fetched on open rather than carried in the table's row data (which only
 * has enough to decide whether the link shows, and which label it opens
 * with): a page with many regrades should not pay for every one of them up
 * front, and the drawer's `canMutate` is then the gate's own answer, not a
 * client-held one.
 */
const RegradeRequestedButton = ({
  submissionId,
  open: requestOpen,
  name,
  assignmentTitle,
  emojiMappings,
  trigger,
}: RegradeRequestedButtonProps) => {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [detail, setDetail] = useState<DetailState>({ status: 'loading' });
  const [reply, setReply] = useState('');
  // The viewer's own staged set, made in this drawer session: `undefined`
  // until they touch the picker, meaning nothing is picked yet, not "their
  // real grades" — the picker opens blank regardless of what's already
  // saved, so a click is a fresh pick, not an edit of the existing one.
  // Several emojis can be staged at once, the same as grading immediately
  // allows. Reset on open so a previous visit's picks never leak into a
  // new one.
  const [stagedGrades, setStagedGrades] = useState<string[] | undefined>(undefined);
  // Set instead of submitting when Approve or Deny doesn't match the staged
  // pick (Deny needs the grade left as it was; Approve needs a new one):
  // cleared on open and the moment the grader touches the picker again.
  const [gradeValidationMessage, setGradeValidationMessage] = useState<string | null>(null);
  // Bumped only when a new validation message is actually shown (never on
  // clear) so the message's own amber wave plays again even when the
  // grader hits the same refusal twice in a row — the message string alone
  // wouldn't change, so a key on the string couldn't replay the animation.
  const [validationWaveKey, setValidationWaveKey] = useState(0);
  const showValidationMessage = (message: string) => {
    setGradeValidationMessage(message);
    setValidationWaveKey(k => k + 1);
  };
  const { isDarkMode } = useDarkMode();
  const { fetcher } = useGlobalFetcher();
  const { user } = useUser();
  const classroom = useStore(state => state.classroom);
  // Which of the shared fetcher's submissions is in flight for this drawer,
  // so its completion is handled once, the right way, and not mistaken for
  // some other submission elsewhere in the app finishing. 'stage-grade' is the
  // first half of an Approve/Deny that also commits a staged pick: its own
  // completion fires the resolve submit next, the status for which lives in
  // `resolveAfterGradeRef`.
  const pendingRef = useRef<'resolve' | 'grade' | 'stage-grade' | null>(null);
  const resolveAfterGradeRef = useRef<'APPROVED' | 'DENIED' | null>(null);
  // The add/remove calls still needed to turn the real staged-off set into
  // the one staged here, in order; drained one at a time as each finishes
  // (see the fetcher-completion effect below), then the actual resolve
  // fires once none are left.
  const stageQueueRef = useRef<
    Array<{ action: 'addGrade'; emoji: string } | { action: 'removeGrade'; gradeId: string }>
  >([]);
  const busy = Boolean(fetcher && fetcher.state !== 'idle' && pendingRef.current);

  // Fetches (or re-fetches) this submission's detail; `cancelled` lets the
  // opening effect below ignore a response that arrives after the drawer has
  // since closed.
  const loadDetail = (classroomSlug: string, isCancelled: () => boolean) => {
    setDetail({ status: 'loading' });
    fetch(`/api/submission-panel/${classroomSlug}/${submissionId}`)
      .then(res => {
        if (!res.ok) throw new Error(`Failed (${res.status})`);
        return res.json() as Promise<SubmissionDetailData & { canMutate: boolean }>;
      })
      .then(data => {
        if (!isCancelled()) setDetail({ status: 'ready', data });
      })
      .catch(() => {
        if (!isCancelled()) setDetail({ status: 'error' });
      });
  };

  useEffect(() => {
    if (!drawerOpen || !classroom?.slug) return;
    let cancelled = false;
    setStagedGrades(undefined);
    setGradeValidationMessage(null);
    loadDetail(classroom.slug, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [drawerOpen, classroom?.slug, submissionId]);

  // The shared fetcher also carries the picker's own grade changes
  // (`/api/gitRepoAssignment`) and this drawer's own resolve
  // (`updateRegradeRequest`): remember which one just started so its
  // completion (not some unrelated submission's) is the one acted on below.
  // `fetcher`, `classroom` and `loadDetail` are deliberately left out of the
  // deps: this effect should run only on a state/action transition, not on
  // every render a new fetcher or store snapshot brings.
  useEffect(() => {
    if (!fetcher) return;
    if (fetcher.state !== 'idle') {
      if (fetcher.formAction?.includes('updateRegradeRequest')) {
        pendingRef.current = 'resolve';
      } else if (fetcher.formAction?.includes('/api/gitRepoAssignment/')) {
        // Don't clobber 'stage-grade': this is the staged pick's own submit,
        // on its way to the resolve that follows it below, not some other
        // grade change elsewhere on the page.
        if (pendingRef.current !== 'stage-grade') pendingRef.current = 'grade';
      }
      return;
    }
    const finished = pendingRef.current;
    if (!finished) return;
    pendingRef.current = null;
    if (finished === 'resolve') {
      // Only close on success: an error leaves the drawer open so the
      // reply and the choice aren't lost, and the grader can retry.
      if ((fetcher.data as { error?: string } | undefined)?.error) return;
      setReply('');
      setStagedGrades(undefined);
      setGradeValidationMessage(null);
      setDrawerOpen(false);
      return;
    }
    if (finished === 'stage-grade') {
      // One queued add/remove just finished: a failure stops here, the rest
      // of the queue dropped, nothing resolved, whatever's already saved
      // stays saved — the picker still shows the full staged set, so the
      // grader can just retry Approve/Deny to pick up where this left off.
      if ((fetcher.data as { error?: string } | undefined)?.error) {
        stageQueueRef.current = [];
        resolveAfterGradeRef.current = null;
        return;
      }
      submitNextQueued();
      return;
    }
    // A grade changed elsewhere on the page (this drawer's own picker never
    // submits on its own while staged): re-fetch so it shows up here too,
    // without closing and reopening — this detail is fetched once on open,
    // not kept live by any loader.
    if (drawerOpen && classroom?.slug) loadDetail(classroom.slug, () => false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher?.state, fetcher?.formAction]);

  const submitResolve = (status: 'APPROVED' | 'DENIED') => {
    if (detail.status !== 'ready' || !detail.data.regrade) return;
    pendingRef.current = 'resolve';
    fetcher!.submit(
      {
        request: { id: detail.data.regrade.id },
        status,
        ...(reply.trim() ? { comment: reply.trim() } : {}),
      },
      {
        method: 'post',
        action: `/api/operation/?action=updateRegradeRequest`,
        encType: 'application/json',
      }
    );
  };

  // Fires the next queued add/remove, or, once the queue is drained, the
  // actual resolve those calls were building up to.
  const submitNextQueued = () => {
    const next = stageQueueRef.current.shift();
    if (!next) {
      const status = resolveAfterGradeRef.current;
      resolveAfterGradeRef.current = null;
      if (status) submitResolve(status);
      return;
    }
    if (detail.status !== 'ready') return;
    pendingRef.current = 'stage-grade';
    const gitRepoAssignment = {
      id: submissionId,
      assignment_id: detail.data.assignment.id,
      studentId: detail.data.submission.student_id ?? null,
      teamId: detail.data.submission.team_id ?? null,
    };
    if (next.action === 'addGrade') {
      fetcher!.submit(
        {
          repoName: detail.data.submission.repo_name,
          gitRepoAssignment,
          graderId: user!.id,
          grade: next.emoji,
          studentId: detail.data.submission.student_id ?? null,
          teamId: detail.data.submission.team_id ?? null,
          // This queue already computed the exact add/remove pair needed to
          // reach the staged set (a kept row included, for a stack): the
          // server's own "replace while a regrade is open" rule, meant for a
          // fresh click on the ordinary picker, would otherwise undo that
          // kept row a second time.
          skipOpenRegradeReplace: true,
          // This queue and the final resolve share the app's one global
          // fetcher; a `success` response here would make that fetcher's own
          // completion effect reset it mid-queue (racing this component's own
          // effect above), dropping every queued call after this one.
          silent: true,
        },
        {
          method: 'post',
          action: `/api/gitRepoAssignment/${classroom?.slug}?action=addGrade`,
          encType: 'application/json',
        }
      );
    } else {
      fetcher!.submit(
        {
          repoName: detail.data.submission.repo_name,
          gitRepoAssignment,
          grade: { id: next.gradeId },
          // The server now refuses an ordinary removeGrade outright while a
          // regrade is open (see the matching flag on addGrade above): this
          // queue's own removes are exactly the diff this resolution needs,
          // not a fresh click on the ordinary picker.
          skipOpenRegradeReplace: true,
          // See the matching comment in the addGrade branch above.
          silent: true,
        },
        {
          method: 'post',
          action: `/api/gitRepoAssignment/${classroom?.slug}?action=removeGrade`,
          encType: 'application/json',
        }
      );
    }
  };

  const canResolve =
    detail.status === 'ready' &&
    detail.data.canMutate &&
    detail.data.regrade?.status === 'IN_REVIEW';
  // Already decided: the Grade section below shows the history only, no live
  // picker — changing the grade further always happens through the normal
  // picker (the gradebook's own panel), never through a past regrade's own
  // drawer, whatever the classroom's own mutation rule otherwise allows.
  const regradeResolved =
    detail.status === 'ready' &&
    Boolean(detail.data.regrade) &&
    detail.data.regrade!.status !== 'IN_REVIEW';
  // This regrade's own prior grade rows — recorded before the request was
  // ever filed, whoever gave them (matches the server's own rule for what a
  // resolution clears, `clearStaleGradesInScope`) — and just their emojis,
  // for set comparisons below. A regrade answers "what should the grade be
  // now" for the whole submission, not only whichever grader happens to be
  // the one resolving it: the grader who gave the original pick and the one
  // resolving it are often the same person, but never assumed to be.
  const priorGradeRows =
    detail.status === 'ready' && detail.data.regrade
      ? detail.data.submission.grades.filter(
          g => new Date(g.created_at) <= new Date(detail.data.regrade!.created_at)
        )
      : [];
  const priorGrades = priorGradeRows.map(g => g.emoji);
  // What the picker (and the history preview below) shows as picked: nothing,
  // until the grader actually clicks something — the real grade(s) stay
  // visible in the history above regardless, so this starting blank never
  // hides them, it just doesn't presume a pick that hasn't been made. Once
  // touched, this is exactly the set of clicks so far (several at once, same
  // as immediately), built up from nothing rather than from the real grades.
  // The footer's "now" is a different question — what the grade will
  // actually become either way — so it falls back to the real grades
  // instead of this when untouched (below).
  const stagedSelection = stagedGrades ?? [];
  const sameSet = (a: string[], b: string[]) =>
    a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');
  // Nothing currently picked (never touched, or touched and emptied back
  // out) is never "changed": there's no way to stage a removal through a
  // picker that starts blank, only a new, distinct pick — the same emptied
  // state "now" falls back to the real grade for above.
  const changed = stagedSelection.length > 0 && !sameSet(stagedSelection, priorGrades);
  // The viewer's whole current staged selection, previewing as if it were
  // already saved, today, entirely under their own name — every emoji they
  // keep or add, not only the net-new ones: resolving a regrade is always
  // the resolving grader's own fresh call on the whole thing, a separate
  // grader assigning their own (possibly stacked) grade, whatever any kept
  // emoji's row happened to be attributed to before. Empty whenever nothing
  // is meaningfully staged (untouched, or reverted back to the prior set).
  const stagedAfterRows = changed
    ? stagedSelection.map(emoji => ({
        id: `staged-${emoji}`,
        emoji,
        grader_id: user?.id ?? null,
        grader: user ? { id: user.id, name: user.name ?? null } : null,
        created_at: new Date(),
      }))
    : [];

  // Highest-scoring emoji first, the same order the row's own badges sort
  // in (EmojisDisplay) — not the order they were picked in.
  const sortByScore = (emojis: string[]) =>
    [...emojis].sort((a, b) => Number(emojiMappings[b] ?? 0) - Number(emojiMappings[a] ?? 0));

  // Touching the picker again retires whichever validation message was
  // showing: it was about the set that just changed. A click builds up from
  // nothing, not from the real grades — clicking one emoji picks exactly
  // that one, clicking several stacks them, the same add-or-remove shape an
  // immediate click always has.
  const stage = (emoji: string, selected: boolean) => {
    setGradeValidationMessage(null);
    setStagedGrades(prev => {
      const base = prev ?? [];
      return selected ? [...base, emoji] : base.filter(e => e !== emoji);
    });
  };

  const resolve = (status: 'APPROVED' | 'DENIED') => {
    if (busy || detail.status !== 'ready' || !detail.data.regrade) return;
    // A set comparison, not "did they touch the picker": clicking away and
    // landing back on the original set (or never touching it at all) are
    // the same thing here, neither an approvable change nor a denyable one.
    // Deny means the set stands as it was; Approve means it doesn't — a
    // pick that contradicts the button just clicked is refused in place,
    // without submitting or closing, so the grader can fix the one or the
    // other before trying again.
    if (status === 'DENIED' && changed) {
      showValidationMessage(
        'To Deny this regrade request, please deselect the grade you chose above. The final grade will be unchanged.'
      );
      return;
    }
    if (status === 'APPROVED' && !changed) {
      showValidationMessage('To Approve this regrade request, please select a new grade.');
      return;
    }
    setGradeValidationMessage(null);
    if (!changed) {
      // DENIED with nothing staged: resolve carries no grade change of its own.
      submitResolve(status);
      return;
    }
    // APPROVED with a different set staged: save every add and remove it
    // takes to reach that set first, the resolve only once they've all
    // succeeded, so a save failure never resolves the request out from
    // under a still-unsaved pick.
    resolveAfterGradeRef.current = status;
    stageQueueRef.current = [
      ...priorGradeRows
        .filter(g => !stagedSelection.includes(g.emoji))
        .map(g => ({ action: 'removeGrade' as const, gradeId: g.id })),
      ...stagedSelection
        .filter(emoji => !priorGrades.includes(emoji))
        .map(emoji => ({ action: 'addGrade' as const, emoji })),
    ];
    submitNextQueued();
  };

  // What the grade was when the regrade was requested, and what it will
  // actually be either way: never blank — the real grade(s) stand in
  // whenever nothing's picked, matching `changed` above (false in that same
  // case). Not blank like the picker itself, though, which is asking for a
  // new pick, not showing the current one. Every real row this regrade's
  // own prior grade never touched (a genuinely different, unrelated
  // grader's own contribution) plus whatever the viewer is resolving to —
  // a replace never leaves "now" stacked with a different grader's prior
  // pick the resolution is dropping.
  const wasEmojis = sortByScore(
    detail.status === 'ready' ? (detail.data.regrade?.previous_grade ?? []) : []
  );
  const priorIds = new Set(priorGradeRows.map(g => g.id));
  const nowEmojis = sortByScore(
    detail.status === 'ready'
      ? [
          ...detail.data.submission.grades.filter(g => !priorIds.has(g.id)).map(g => g.emoji),
          ...(stagedSelection.length > 0 ? stagedSelection : priorGrades),
        ]
      : []
  );

  return (
    <>
      {trigger ? (
        trigger(() => setDrawerOpen(true))
      ) : (
        /* A flex wrapper, like the Repo column's own "Show analytics" extra:
           without it, the bare button sits in a block line box that inherits
           the table's ambient (larger) line-height, leaving visible empty
           space above the text that a margin can't correct. The small
           negative margin closes the rest: the feedback icon's own h-7 w-7
           tap target is taller than its glyph, so items-center leaves a couple
           more invisible pixels above the caption than the Repo column's main
           row (whose content has no such oversized tap target) ever has. */
        <div className="-mt-0.5 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className={`${linkClass(requestOpen)} inline-flex items-center gap-1`}
            data-testid="regrade-requested-button"
          >
            {!requestOpen && <IconCheck size={12} stroke={3} />}
            {requestOpen ? 'Resolve regrade' : 'Regrade resolved'}
          </button>
        </div>
      )}
      <ConfigProvider
        theme={{ algorithm: isDarkMode ? theme.darkAlgorithm : theme.defaultAlgorithm }}
      >
        <Drawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          size="min(420px, 100vw)"
          closeIcon={<IconX className="text-ink-1" size={18} />}
          data-testid="regrade-requested-drawer"
          title={
            <div className="flex flex-col min-w-0">
              <span className="truncate text-sm font-semibold text-ink-0">{name}</span>
              {assignmentTitle && (
                <span className="truncate text-xs font-normal text-ink-3">{assignmentTitle}</span>
              )}
            </div>
          }
          footer={
            canResolve ? (
              <div className="flex items-center justify-between gap-3">
                <div
                  className="flex items-center gap-1 text-xs text-ink-3"
                  data-testid="submission-panel-regrade-was-now"
                >
                  <span>was</span>
                  {wasEmojis.length > 0 ? (
                    wasEmojis.map((emoji, i) => (
                      <Emoji key={`was-${i}`} emoji={emoji} fontSize={14} />
                    ))
                  ) : (
                    // No prior grade at all (`previous_grade: []`): the same
                    // light-gray "no grade yet" convention EmojiGrader uses,
                    // in place of an empty row.
                    <IconGhost
                      size={14}
                      className="text-gray-300 dark:text-gray-600"
                      data-testid="submission-panel-regrade-was-ghost"
                    />
                  )}
                  <span>now</span>
                  {nowEmojis.map((emoji, i) => (
                    <Emoji key={`now-${i}`} emoji={emoji} fontSize={14} />
                  ))}
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button
                    disabled={busy}
                    onClick={() => resolve('DENIED')}
                    data-testid="submission-panel-regrade-deny"
                  >
                    Deny, keep grade
                  </Button>
                  <Button
                    type="primary"
                    loading={busy}
                    onClick={() => resolve('APPROVED')}
                    data-testid="submission-panel-regrade-approve"
                  >
                    Approve
                  </Button>
                </div>
              </div>
            ) : null
          }
        >
          {detail.status === 'loading' && (
            <div className="py-8 text-center text-sm text-ink-3">Loading…</div>
          )}
          {detail.status === 'error' && (
            <div className="py-8 text-center text-sm text-red-600 dark:text-red-400">
              Couldn&apos;t load this submission.
            </div>
          )}
          {detail.status === 'ready' && (
            <div className="flex flex-col gap-5">
              <RegradeSubmissionSummary
                repoName={detail.data.submission.repo_name}
                issueNumber={detail.data.submission.provider_issue_number}
                feedbackPlace={detail.data.assignment.feedback_place}
                feedback={detail.data.feedback}
              />
              {detail.data.regrade && (
                <RegradeBox
                  key={detail.data.regrade.id}
                  request={detail.data.regrade}
                  reply={canResolve ? reply : undefined}
                  onReplyChange={canResolve ? setReply : undefined}
                  disabled={busy}
                />
              )}
              <SubmissionGradeSection
                submission={detail.data.submission}
                assignmentId={detail.data.assignment.id}
                canMutate={detail.data.canMutate}
                readOnly={regradeResolved}
                emojiMappings={emojiMappings}
                previousGrade={detail.data.regrade?.previous_grade}
                resolvedBy={detail.data.regrade?.resolved_by}
                resolvedAt={detail.data.regrade?.resolved_at ?? undefined}
                staged={canResolve ? stagedSelection : undefined}
                onStage={canResolve ? stage : undefined}
                gradeValidationMessage={canResolve ? gradeValidationMessage : undefined}
                gradeValidationWaveKey={validationWaveKey}
                priorGradeRows={canResolve ? priorGradeRows : undefined}
                stagedAfterRows={canResolve ? stagedAfterRows : undefined}
              />
            </div>
          )}
        </Drawer>
      </ConfigProvider>
    </>
  );
};

export default RegradeRequestedButton;
