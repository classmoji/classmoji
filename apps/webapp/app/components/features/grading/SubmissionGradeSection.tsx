import dayjs from 'dayjs';
import { IconArrowRight } from '@tabler/icons-react';
import { useGlobalFetcher } from '~/hooks';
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

/** The latest of a group's own dates — what matters is when it was last touched, not every individual pick's own date. */
const latestDate = (grades: GradeWithGrader[]): Dateish =>
  grades.reduce<Dateish>((latest, g) => {
    if (!g.created_at) return latest;
    if (!latest) return g.created_at;
    return new Date(g.created_at) > new Date(latest) ? g.created_at : latest;
  }, undefined);

/** Several emoji from the one grader, shown once with one name and one date — never a chip per emoji. */
const GroupChip = ({
  group,
  byScoreDesc,
}: {
  group: GraderGroup;
  byScoreDesc: (a: GradeWithGrader, b: GradeWithGrader) => number;
}) => {
  const sorted = [...group.grades].sort(byScoreDesc);
  const name = sorted.find(g => g.grader?.name)?.grader?.name ?? '';
  const date = latestDate(sorted);
  return (
    <span className="inline-flex items-center gap-1">
      {sorted.map((g, i) => (
        <Emoji key={i} emoji={g.emoji} fontSize={16} />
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
   * One synthetic row per staged emoji not yet saved: the history above the
   * picker counts these in beside `submission.grades`' real entries for the
   * same grader, grouped into that grader's one "after" set rather than
   * shown as a row of their own — Approve is what turns a preview into a
   * real row. Also the one signal (with `stagedGradeRemovals`) that names
   * which grader is actively staging, so their own before/after shows as a
   * pair and nobody else's does. Omitted, or empty, wherever nothing is
   * staged, or grading isn't staged at all.
   */
  stagedGradePreviews?: GradeWithGrader[];
  /**
   * The viewer's own real rows the staged set no longer includes — about to
   * be removed on Approve, but not yet, so they still count toward their
   * grader's "before" group here. Distinguishes a real replace (something
   * removed) from a plain stack (nothing removed, only added): either way
   * their whole group (kept and added rows together) still shows as one
   * "after", but only a replace has a "before" beyond it worth drawing an
   * arrow from. Omitted, or empty, wherever nothing is staged, or grading
   * isn't staged at all.
   */
  stagedGradeRemovals?: GradeWithGrader[];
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
 * is actively staged (`stagedGradePreviews` and `stagedGradeRemovals` given
 * together, however many of either are empty), every grader this change
 * concerns — whoever has a row pending removal, and whoever's giving the new
 * pick, often the same person stacking or replacing their own earlier grade,
 * but not when a resolution replaces a different grader's prior pick with
 * the viewer's own — has their real rows right now (removed or not —
 * nothing is actually gone until Approve) lead to what they'll be once the
 * staged removal and additions are both counted in, stacked or not; every
 * other grader's own group stands beside it, untouched and unarrowed. A
 * change with no "before" to lead from (a grader staging their very first
 * pick, or the regrade's prior grade was never a real row these graders ever
 * had) shows alone, picking up the arrow from whatever genuinely comes
 * before it. Outside
 * any active staging — nothing picked yet, or a regrade already resolved —
 * a regrade's `previous_grade` snapshot leads the same way whenever it no
 * longer matches the grade as it stands at all, whether that emoji is gone
 * as a row (a replace) or simply joined by another since (a stack: nothing
 * removed, only added — so the snapshot's own emoji is still there too, in
 * the group it leads to). Either way the snapshot shows bare and
 * unattributed, the full set it names, not a computed diff of it: no single
 * grader or date is owed for a submission-wide snapshot, and the regrade box
 * no longer shows a grade of its own, so this is the one place "what the
 * grade was, and is now" shows, instead of the ambiguous "was X now Y" the
 * regrade box used to (which read as the student's own ask — it never is
 * one).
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
  stagedGradePreviews,
  stagedGradeRemovals,
  readOnly = false,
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

  // What a staged removal takes away is still a real row until it's actually
  // gone (Approve hasn't happened yet), so it keeps its own grader and date;
  // what's left afterward is every real row minus those, plus any staged
  // additions (also still previews, not real rows yet).
  const removedIds = new Set((stagedGradeRemovals ?? []).map(g => g.id));
  const keptGrades = submission.grades.filter(g => !removedIds.has(g.id));
  const currentGrades = [...keptGrades, ...(stagedGradePreviews ?? [])].sort(byScoreDesc);
  const removedGrades = [...(stagedGradeRemovals ?? [])].sort(byScoreDesc);
  const graded = submission.grades.length > 0;

  const currentEmojis = [...currentGrades, ...removedGrades].map(g => g.emoji);
  const sameSet = (a: string[], b: string[]) =>
    a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');

  // Whether a change is actively being staged at all — a pending removal, a
  // fresh addition, or both. Not keyed to one grader: resolving a regrade
  // can replace a different grader's own prior pick with the viewer's new
  // one, and the two sides of that transition are rarely the same person.
  const activelyStaging =
    (stagedGradeRemovals?.length ?? 0) > 0 || (stagedGradePreviews?.length ?? 0) > 0;

  // The regrade's snapshot, shown bare (unattributed — no grader or date
  // survives for it) whenever it no longer matches the grade as it stands:
  // not just an emoji gone as a row (a true replace), but also the snapshot
  // simply joined by others since (a stack: nothing removed, only added) —
  // either way the set as a whole differs, so there's something to lead an
  // arrow from. While a change is actively staged, though, only the part of
  // the snapshot genuinely missing (gone as a row, no staged removal
  // pending against it) gets this treatment: anything a staged removal is
  // only pending against, or that a different grader's own untouched row
  // still carries, already shows below with full attribution — showing it
  // again here bare would just repeat it.
  const missingPrevious = !activelyStaging
    ? previousGrade && previousGrade.length > 0 && !sameSet(previousGrade, currentEmojis)
      ? [...previousGrade].sort((a, b) => scoreOf(b) - scoreOf(a))
      : []
    : [...(previousGrade?.filter(emoji => !currentEmojis.includes(emoji)) ?? [])].sort(
        (a, b) => scoreOf(b) - scoreOf(a)
      );

  const steps: { key: string; node: React.ReactNode; arrow: boolean }[] = [];
  if (missingPrevious.length > 0) {
    steps.push({
      key: 'previous',
      arrow: false,
      node: (
        <span className="inline-flex items-center gap-1">
          {missingPrevious.map((emoji, i) => (
            <Emoji key={i} emoji={emoji} fontSize={16} />
          ))}
        </span>
      ),
    });
  }
  if (activelyStaging) {
    // Every grader this staged change actually concerns: whoever has a row
    // pending removal, and whoever's giving the new pick (named on every
    // staged preview) — often the same person re-staging their own grade,
    // but not when a resolution replaces a different grader's prior pick
    // with the viewer's own. Each such grader's rows collapse to one
    // before/after pair, never a chip per row they touch; everyone else's
    // own row stands untouched beside it.
    const affectedGraderIds = new Set([
      ...removedGrades.map(g => g.grader_id ?? g.id),
      ...(stagedGradePreviews ?? []).map(g => g.grader_id ?? g.id),
    ]);
    // Every one of an affected grader's real rows right now, kept or not —
    // nothing is actually gone until Approve — not just the ones pending
    // removal: a pure stack (nothing removed, only added) still has a
    // "before" to lead from, the grader's one kept row.
    const beforeGroups = groupByGrader(
      submission.grades.filter(g => affectedGraderIds.has(g.grader_id ?? g.id))
    );
    const afterGroups = groupByGrader(
      currentGrades.filter(g => affectedGraderIds.has(g.grader_id ?? g.id))
    );
    beforeGroups.forEach(group => {
      steps.push({
        key: `staged-before-${group.graderId}`,
        arrow: steps.length > 0,
        node: <GroupChip group={group} byScoreDesc={byScoreDesc} />,
      });
    });
    afterGroups.forEach((group, i) => {
      steps.push({
        key: `staged-after-${group.graderId}`,
        arrow: i === 0 && beforeGroups.length > 0,
        node: <GroupChip group={group} byScoreDesc={byScoreDesc} />,
      });
    });
    // Every other grader's own rows stand as they are, untouched by this
    // staging: their own group each, never joined to it by an arrow.
    groupByGrader(currentGrades.filter(g => !affectedGraderIds.has(g.grader_id ?? g.id))).forEach(
      group => {
        steps.push({
          key: `other-${group.graderId}`,
          arrow: false,
          node: <GroupChip group={group} byScoreDesc={byScoreDesc} />,
        });
      }
    );
  } else {
    // Nothing is actively staged: every current grade, one group per grader
    // (several emoji from the one grader share a single set of details).
    groupByGrader(currentGrades).forEach((group, i) => {
      steps.push({
        key: group.graderId,
        arrow: i === 0 && missingPrevious.length > 0,
        node: <GroupChip group={group} byScoreDesc={byScoreDesc} />,
      });
    });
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
            {gradeValidationMessage && (
              <p
                className="m-0 text-xs text-amber-ink"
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
