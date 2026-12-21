import dayjs from 'dayjs';
import { Tooltip } from 'antd';
import { IconArrowRight } from '@tabler/icons-react';
import { useGlobalFetcher } from '~/hooks';
import { OPEN_REGRADE_GRADING_REFUSED_MESSAGE } from '@classmoji/utils';
import Emoji from '~/components/ui/display/Emoji';
import EmojiGradeOptions from './EmojiGradeOptions';
import type { Dateish } from './SubmissionDetail';

export const Section = ({ label, children }: { label?: string; children: React.ReactNode }) => (
  <section className="flex flex-col gap-2">
    {label && (
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-ink-3">{label}</h3>
    )}
    {children}
  </section>
);

const when = (value: Dateish) => (value ? dayjs(value).format('MMM D') : null);

export interface GradeWithGrader {
  id: string;
  emoji: string;
  grader_id: string | null;
  grader: { id: string; name: string | null } | null;
  /** Never actually null (the column has no null case): typed without it so this is assignable to `EmojiGradeOptions`'s own `GraderGrade`. */
  created_at?: string | Date;
}

/** One grader's rows, grouped for display: several emoji, one set of details. */
interface GraderGroup {
  graderId: string;
  grades: GradeWithGrader[];
}

/** The row of a group that was touched most recently — whose name and date the group's chip shows, whether the group is one grader's own rows or several graders' prior rows merged into one "before" step. */
const latestToucher = (grades: GradeWithGrader[]): GradeWithGrader | undefined =>
  grades.reduce<GradeWithGrader | undefined>((latest, g) => {
    if (!g.created_at) return latest;
    if (!latest?.created_at) return g;
    return new Date(g.created_at) > new Date(latest.created_at) ? g : latest;
  }, undefined);

/** Several emoji shown once with one name and one date — never a chip per emoji. The name and date are always the single most-recently-touched row's: for one grader's own stacked rows that's trivially them, and for several distinct graders' rows merged into one group (a regrade's combined "before") it's whoever touched it last, not whoever's pick happens to sort first by score. */
const GroupChip = ({
  group,
  byScoreDesc,
}: {
  group: GraderGroup;
  byScoreDesc: (a: GradeWithGrader, b: GradeWithGrader) => number;
}) => {
  const sorted = [...group.grades].sort(byScoreDesc);
  const toucher = latestToucher(group.grades);
  const name = toucher?.grader?.name ?? '';
  const date = toucher?.created_at;
  return (
    <span className="inline-flex items-center gap-1">
      {sorted.map((g, i) => (
        <Emoji key={i} emoji={g.emoji} fontSize={16} interactive={false} />
      ))}
      {name}
      {date && <span className="text-ink-3">· {when(date)}</span>}
    </span>
  );
};

/** Same-grader rows merged into one group each, in the order their first (highest-scoring) row appears. */
const groupByGrader = (grades: GradeWithGrader[]): GraderGroup[] => {
  const order: string[] = [];
  const byGrader = new Map<string, GradeWithGrader[]>();
  for (const grade of grades) {
    const key = grade.grader_id ?? grade.id;
    if (!byGrader.has(key)) {
      order.push(key);
      byGrader.set(key, []);
    }
    byGrader.get(key)!.push(grade);
  }
  return order.map(graderId => ({ graderId, grades: byGrader.get(graderId)! }));
};

export interface SubmissionGradeSectionProps {
  submission: {
    id: string;
    student_id: string | null;
    team_id: string | null;
    repo_name: string;
    grades: GradeWithGrader[];
  };
  assignmentId: string;
  /** The grade picker shows only where the classroom takes changes. */
  canMutate: boolean;
  emojiMappings: Record<string, unknown>;
  /** A regrade's own snapshot of what the grade was when it was requested
   * (`RegradeRequest.previous_grade`), open or already resolved. Picking a
   * new, distinct grade while a regrade is open replaces the grader's own
   * prior pick rather than stacking it, so that prior grade is no longer a
   * row in `submission.grades` — this is the only place it still exists. */
  previousGrade?: string[] | null;
  /**
   * Who resolved this regrade, and when (`RegradeRequest.resolved_by` /
   * `resolved_at`), given once it's actually decided. Once the grade
   * genuinely differs from `previousGrade`'s snapshot, every current row
   * that snapshot still names (kept, not actually replaced) or that this
   * resolver gave is one merged "after" group under their own name and
   * date — the live preview while staging already showed it this way, and
   * the record left behind matches: resolving a regrade is the resolver's
   * own fresh call on the whole thing, not whichever grader a kept emoji's
   * row happens to still be attributed to. A genuinely different grader's
   * own row this resolution never touched stands apart, under their own
   * name, as it always has.
   */
  resolvedBy?: { id: string; name: string | null } | null;
  resolvedAt?: Dateish;
  /**
   * While a regrade on this submission still needs a decision, the owning
   * drawer holds the viewer's picks back from the server until Approve or
   * Deny: given together, these pass straight through to `EmojiGradeOptions`
   * in place of its own immediate submit (`staged`, the viewer's own staged
   * set, however many emojis, stands in for the real one). Omitted
   * everywhere grading is immediate, as it always has been (the gradebook's
   * panel; a resolved or no regrade).
   */
  staged?: string[];
  onStage?: (emoji: string, selected: boolean) => void;
  /**
   * An amber line shown just beneath the picker: the owning drawer sets this
   * when Approve or Deny is clicked with a pick that doesn't match what that
   * decision requires (Deny needs the set left as it was; Approve needs a
   * different one) instead of submitting either.
   */
  gradeValidationMessage?: string | null;
  /**
   * Bumped by the owning drawer each time it sets a new `gradeValidationMessage`
   * (never on clear), so the message's own amber wave replays even when the
   * grader hits the same refusal twice in a row — used only as a React `key`,
   * read by nothing else.
   */
  gradeValidationWaveKey?: number;
  /**
   * This regrade's own prior grade rows — recorded before the request was
   * filed, whoever gave them, real and not yet actually gone even for one
   * the staged set drops (Approve is what actually removes it) — the
   * "before" side of the arrow while a change is actively staged. Given
   * (possibly empty) exactly when `stagedAfterRows` is; omitted wherever
   * grading is immediate or nothing can be staged.
   */
  priorGradeRows?: GradeWithGrader[];
  /**
   * The viewer's whole current staged selection, previewing as if it were
   * already saved, today, entirely under their own name: every emoji they
   * keep or add, not only the net-new ones — resolving a regrade is always
   * the resolving grader's own fresh call on the whole thing, a separate
   * grader assigning their own (possibly stacked) grade, whatever any kept
   * emoji's row was attributed to before. The one signal that anything is
   * actively staged at all: empty whenever nothing is (untouched, or
   * reverted back to the prior set), never just omitted in that case, so
   * its length alone decides whether the before/after arrow shows.
   */
  stagedAfterRows?: GradeWithGrader[];
  /**
   * True for an already-resolved regrade's own drawer: the grade history
   * above still shows what the decision left, but there is no live picker
   * here at all, whatever `canMutate` says — changing the grade further is
   * always allowed, just not through a past regrade's own record. That
   * happens through the normal picker (the gradebook's own panel, or this
   * same component with `readOnly` left false), which isn't tied to any
   * regrade's lifecycle. Omitted, or false, everywhere a picker is wanted:
   * the gradebook's panel, and this component's own drawer while its
   * regrade is still open.
   */
  readOnly?: boolean;
  /**
   * True while this submission's latest regrade request is still open
   * (`IN_REVIEW`) AND `onStage` is not given — i.e. the gradebook panel's
   * own immediate picker (`SubmissionDetail`), never the regrade drawer's
   * own staged picker, which is the one intentional way to change the grade
   * while a regrade is open. Disables the picker and shows the same red
   * refusal message the submission row's badge does, instead of letting a
   * click post directly: the grade can then change only through that
   * regrade's own staged Approve/Deny.
   */
  regradeOpen?: boolean;
}

/**
 * The grade's own history (read-only, each dated) and, unless `readOnly`,
 * the viewer's own grade picker — shared so the gradebook's submission panel
 * (`SubmissionDetail`) and the "Resolve regrade" / "Regrade resolved"
 * drawers (`RegradeRequestedButton`, which shows only this beneath the
 * regrade box: the submission is already the row the grader clicked from)
 * show one implementation of it. `readOnly` drops the picker entirely once a
 * regrade is resolved: that drawer becomes a fixed record of the decision,
 * not a second place to keep grading from — the gradebook's own panel still
 * grades normally, unaffected by any regrade.
 *
 * Every grade that is, or is about to be, part of the submission shows,
 * highest-scoring emoji first within a group, the same order the row's own
 * badges sort in (`EmojisDisplay`); several emoji from the one grader (a
 * stacked pick, kept and added rows together while staging) are one group —
 * one set of details, never a chip repeated per emoji. An arrow shows only
 * where something is actually changing: while a regrade on this submission
 * is actively staged (`stagedAfterRows` non-empty), this regrade's own prior
 * grade (`priorGradeRows`, every row recorded before the request was filed,
 * whoever gave it — real, not yet actually gone even for one the staged set
 * drops) leads to the viewer's whole current staged selection, entirely
 * under their own name: resolving a regrade is always the resolving
 * grader's own fresh call on the whole thing, a separate grader assigning
 * their own (possibly stacked) grade, whatever any kept emoji's row was
 * attributed to before — never split across the old grader's name and the
 * new one's, even for an emoji the viewer re-picked unchanged. Every other,
 * genuinely unrelated row (a different grader's own contribution this
 * regrade's prior grade never concerned, postdating the request) stands
 * beside it, untouched and unarrowed, grouped by whoever actually gave it. A
 * change with no "before" to lead from (nothing of this regrade's own prior
 * grade was ever a real row) shows alone. Outside any active staging —
 * nothing picked yet, or a regrade already resolved — a regrade's
 * `previous_grade` snapshot leads the same way whenever it no longer
 * matches the grade as it stands at all, whether that emoji is gone as a
 * row (a replace) or simply joined by another since (a stack: nothing
 * removed, only added — so the snapshot's own emoji is still there too, in
 * the group it leads to). Either way the snapshot shows bare and
 * unattributed, the full set it names, not a computed diff of it: no single
 * grader or date is owed for a submission-wide snapshot (the live rows
 * backing it are gone once truly resolved, `priorGradeRows` along with
 * them), and the regrade box no longer shows a grade of its own, so this is
 * the one place "what the grade was, and is now" shows, instead of the
 * ambiguous "was X now Y" the regrade box used to (which read as the
 * student's own ask — it never is one).
 */
const SubmissionGradeSection = ({
  submission,
  assignmentId,
  canMutate,
  emojiMappings,
  previousGrade,
  staged,
  onStage,
  gradeValidationMessage,
  gradeValidationWaveKey,
  priorGradeRows,
  stagedAfterRows,
  resolvedBy,
  resolvedAt,
  readOnly = false,
  regradeOpen = false,
}: SubmissionGradeSectionProps) => {
  const { fetcher } = useGlobalFetcher();
  // Grading waits while a regrade resolution for this submission is in
  // flight, and, while staged, while its own staged pick is on its way to
  // the server ahead of that same resolve.
  const regradeBusy = Boolean(
    fetcher &&
    fetcher.state !== 'idle' &&
    (fetcher.formAction?.includes('updateRegradeRequest') ||
      (onStage && fetcher.formAction?.includes('/api/gitRepoAssignment/')))
  );
  // Highest-scoring emoji first, the same order the row's own badges sort in
  // (EmojisDisplay) — a click order never decides display order.
  const scoreOf = (emoji: string) => Number(emojiMappings[emoji] ?? 0);
  const byScoreDesc = <T extends { emoji: string }>(a: T, b: T) =>
    scoreOf(b.emoji) - scoreOf(a.emoji);

  const graded = submission.grades.length > 0;
  const sameSet = (a: string[], b: string[]) =>
    a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');

  // The one signal that a change is actively being staged at all: given,
  // non-empty exactly when the viewer has picked something that genuinely
  // differs from this regrade's own prior grade (untouched, or reverted
  // back to it, both pass through as empty).
  const activelyStaging = (stagedAfterRows?.length ?? 0) > 0;

  const steps: { key: string; node: React.ReactNode; arrow: boolean }[] = [];
  if (activelyStaging) {
    // This regrade's own prior grade, every row of it, whoever gave it,
    // right now — still real until Approve actually happens — leads to the
    // viewer's whole staged selection, one merged group entirely under
    // their own name: a resolution is always the resolving grader's own
    // fresh call on the whole thing, never split across an old grader's
    // name and the new one's just because one emoji happens to repeat.
    //
    // Every prior row is ONE combined "before" step, whether it's one
    // grader's own stack or several distinct graders' rows that predate the
    // regrade (ordinary grading, before any regrade existed): one chip,
    // every emoji together, one arrow to the "after" step — never an arrow
    // between simultaneous prior graders, which would imply a sequence that
    // never happened (GroupChip itself picks the combined chip's name and
    // date from whichever row was touched last).
    const priorGradeRowsList = priorGradeRows ?? [];
    const priorIds = new Set(priorGradeRowsList.map(g => g.id));
    const hasBefore = priorGradeRowsList.length > 0;
    if (hasBefore) {
      steps.push({
        key: 'staged-before',
        arrow: false,
        node: (
          <GroupChip
            group={{ graderId: 'staged-before', grades: priorGradeRowsList }}
            byScoreDesc={byScoreDesc}
          />
        ),
      });
    }
    steps.push({
      key: 'staged-after',
      arrow: hasBefore,
      node: (
        <GroupChip
          group={{ graderId: 'staged-after', grades: stagedAfterRows! }}
          byScoreDesc={byScoreDesc}
        />
      ),
    });
    // Every other, genuinely unrelated row — a different grader's own
    // contribution this regrade's prior grade never concerned — stands
    // beside it exactly as it stands now, untouched and unarrowed, grouped
    // by whoever actually gave it.
    groupByGrader(submission.grades.filter(g => !priorIds.has(g.id))).forEach(group => {
      steps.push({
        key: `other-${group.graderId}`,
        arrow: false,
        node: <GroupChip group={group} byScoreDesc={byScoreDesc} />,
      });
    });
  } else {
    // Nothing is actively staged: every current grade, one group per grader
    // (several emoji from the one grader share a single set of details).
    // The regrade's snapshot, shown bare (unattributed — no grader or date
    // survives for it, the live row(s) behind it gone once truly resolved)
    // whenever it no longer matches the grade as it stands at all: not just
    // an emoji gone as a row (a true replace), but also the snapshot simply
    // joined by another since (a stack: nothing removed, only added — so
    // the snapshot's own emoji is still there too, in the group it leads
    // to).
    const currentGrades = [...submission.grades].sort(byScoreDesc);
    const currentEmojis = currentGrades.map(g => g.emoji);
    const missingPrevious =
      previousGrade && previousGrade.length > 0 && !sameSet(previousGrade, currentEmojis)
        ? [...previousGrade].sort((a, b) => scoreOf(b) - scoreOf(a))
        : [];
    if (missingPrevious.length > 0) {
      steps.push({
        key: 'previous',
        arrow: false,
        node: (
          <span className="inline-flex items-center gap-1">
            {missingPrevious.map((emoji, i) => (
              <Emoji key={i} emoji={emoji} fontSize={16} interactive={false} />
            ))}
          </span>
        ),
      });
    }
    if (missingPrevious.length > 0 && resolvedBy) {
      // The grade genuinely changed, and this regrade is actually resolved:
      // every row the snapshot still names (kept, not really replaced) or
      // that the resolver themselves gave is this resolution's own result,
      // one merged group under the resolver's own name and date — matching
      // exactly what the live preview showed while staging, not whichever
      // grader a kept emoji's row happens to still carry.
      const resolvedRows: GradeWithGrader[] = currentGrades
        .filter(g => previousGrade!.includes(g.emoji) || g.grader_id === resolvedBy.id)
        .map(g => ({
          ...g,
          grader_id: resolvedBy.id,
          grader: resolvedBy,
          created_at: resolvedAt ?? g.created_at,
        }));
      const otherGrades = currentGrades.filter(
        g => !(previousGrade!.includes(g.emoji) || g.grader_id === resolvedBy.id)
      );
      if (resolvedRows.length > 0) {
        steps.push({
          key: 'resolved-after',
          arrow: true,
          node: (
            <GroupChip
              group={{ graderId: resolvedBy.id, grades: resolvedRows }}
              byScoreDesc={byScoreDesc}
            />
          ),
        });
      }
      groupByGrader(otherGrades).forEach(group => {
        steps.push({
          key: `other-${group.graderId}`,
          arrow: false,
          node: <GroupChip group={group} byScoreDesc={byScoreDesc} />,
        });
      });
    } else if (missingPrevious.length === 0 && (priorGradeRows?.length ?? 0) > 0) {
      // An open regrade, not yet touched (or one resolved with no real
      // change): every row this regrade's own snapshot names is still here,
      // untouched — one combined step, exactly the same rule as the
      // activelyStaging branch above, not a chip per original grader (which
      // would wrongly imply a sequence between graders who both simply
      // predate the regrade).
      const priorIds = new Set(priorGradeRows!.map(g => g.id));
      steps.push({
        key: 'current-before',
        arrow: false,
        node: (
          <GroupChip
            group={{ graderId: 'current-before', grades: priorGradeRows! }}
            byScoreDesc={byScoreDesc}
          />
        ),
      });
      groupByGrader(currentGrades.filter(g => !priorIds.has(g.id))).forEach(group => {
        steps.push({
          key: `other-${group.graderId}`,
          arrow: false,
          node: <GroupChip group={group} byScoreDesc={byScoreDesc} />,
        });
      });
    } else {
      groupByGrader(currentGrades).forEach((group, i) => {
        steps.push({
          key: group.graderId,
          arrow: i === 0 && missingPrevious.length > 0,
          node: <GroupChip group={group} byScoreDesc={byScoreDesc} />,
        });
      });
    }
  }

  return (
    <Section label="Grade">
      {steps.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-2 text-xs text-ink-2"
          data-testid="submission-detail-grade-history"
        >
          {steps.map(step => (
            <span key={step.key} className="inline-flex items-center gap-2">
              {step.arrow && (
                <IconArrowRight
                  size={14}
                  className="text-amber-ink"
                  aria-hidden
                  data-testid="submission-detail-grade-arrow"
                />
              )}
              {step.node}
            </span>
          ))}
        </div>
      )}
      {!readOnly &&
        (canMutate ? (
          <>
            {/* Only the gradebook panel's own immediate picker (no `onStage`)
                is gated here: the regrade drawer's own staged picker, given
                `onStage`, is the one intentional way to change the grade
                while a regrade is open, and must not be disabled by its own
                regrade. */}
            {!onStage && regradeOpen ? (
              <Tooltip
                title={OPEN_REGRADE_GRADING_REFUSED_MESSAGE}
                color="#ff4d4f" // --danger (literal: antd's own color parser can't read a var() string)
                trigger={['hover']}
              >
                <span data-testid="submission-detail-grade-open-regrade-tooltip">
                  <EmojiGradeOptions
                    repositoryAssignment={{
                      id: submission.id,
                      assignment_id: assignmentId,
                      studentId: submission.student_id ?? undefined,
                      teamId: submission.team_id ?? undefined,
                      grades: submission.grades,
                      repository: { name: submission.repo_name },
                    }}
                    emojiMappings={emojiMappings}
                    testId="submission-detail-grade-options"
                    className="flex flex-wrap gap-1.5"
                    viewerGradesOnly
                    disabled
                  />
                </span>
              </Tooltip>
            ) : (
              <EmojiGradeOptions
                repositoryAssignment={{
                  id: submission.id,
                  assignment_id: assignmentId,
                  studentId: submission.student_id ?? undefined,
                  teamId: submission.team_id ?? undefined,
                  grades: submission.grades,
                  repository: { name: submission.repo_name },
                }}
                emojiMappings={emojiMappings}
                testId="submission-detail-grade-options"
                className="flex flex-wrap gap-1.5"
                // The grade history is listed above: a click here selects or
                // removes the viewer's own only.
                viewerGradesOnly
                disabled={regradeBusy}
                staged={staged}
                onStage={onStage}
              />
            )}
            {gradeValidationMessage && (
              <p
                key={gradeValidationWaveKey}
                className="grade-validation-wave m-0 text-xs text-amber-ink"
                data-testid="submission-detail-grade-validation"
              >
                {gradeValidationMessage}
              </p>
            )}
          </>
        ) : (
          !graded && <span className="text-xs text-ink-3">No grade yet</span>
        ))}
    </Section>
  );
};

export default SubmissionGradeSection;
