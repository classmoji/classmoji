import Emoji from '~/components/ui/display/Emoji';

export interface RegradeAdjustedGradeProps {
  /** The grade(s) captured when the regrade was requested. */
  previousGrade: string[];
  /** The submission's current grade emoji(s), to compare against. */
  currentEmojis: string[];
  /** The already-built "new" grade markup (GradeBadges, the late penalty's counted emoji). */
  children: React.ReactNode;
}

/**
 * An approved repo regrade's Grade cell treatment: the grade it was before,
 * an arrow, then the grade now (`children`, already built) — the arrow
 * itself is amber-ink, the same token the grade history's own arrow uses
 * (`SubmissionGradeSection`), not the quiz's plain gray (`QuizGradeEmoji`).
 * It shows only when the grade actually changed; an approved regrade that
 * left the grade unchanged renders `children` alone, same as an unapproved
 * one — the Grade cell's caption (`RegradeRequestedButton`'s "Regrade
 * resolved") already says the request was decided, so there is no separate
 * chip to carry that here. Also alone when there was no prior grade at all
 * (`previousGrade` empty): a bare `''!==` comparison against the current
 * grade would read as "changed" and draw an arrow with nothing before it,
 * so an empty `previousGrade` is never "changed" here either — matching the
 * read-only drawer's own history (`SubmissionGradeSection`'s
 * `missingPrevious`), which skips its "before" step the same way.
 */
const RegradeAdjustedGrade = ({
  previousGrade,
  currentEmojis,
  children,
}: RegradeAdjustedGradeProps) => {
  const changed =
    previousGrade.length > 0 &&
    [...previousGrade].sort().join(',') !== [...currentEmojis].sort().join(',');
  return (
    <>
      {changed && (
        <>
          {/* Its own tight gap between stacked "before" emojis, same as
           * EmojisDisplay's "after" side — the parent's wider gap-1.5 is
           * for spacing this whole group from the arrow, not emoji from
           * emoji. */}
          <span className="inline-flex items-center gap-0.5">
            {previousGrade.map((emoji, i) => (
              // 18px and the same p-px box as EmojisDisplay's own badge: the
              // current grade's emoji renders through that component, not a
              // bare Emoji, so matching its padding keeps the two the same
              // visual size, the pairing QuizGradeEmoji gets for free by using
              // one bare Emoji on both sides.
              <span key={i} className="inline-flex p-px opacity-80">
                <Emoji emoji={emoji} fontSize={18} />
              </span>
            ))}
          </span>
          <span aria-hidden className="text-xs text-amber-ink">
            →
          </span>
        </>
      )}
      {children}
    </>
  );
};

export default RegradeAdjustedGrade;
