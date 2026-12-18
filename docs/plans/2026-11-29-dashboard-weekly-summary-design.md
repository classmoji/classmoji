# Student dashboard: personalized weekly summary text

Design notes from the dashboard redesign mockup (Artifact prototype, Iteration 2's
"This week in CS 31" area). Captures the generation rules for the per-student
descriptive summary text so it can later be ported into a real loader-side
template function. The mockup's text is currently **hardcoded** — this document
is the spec for making it real.

See the feasibility research summary in this conversation for background: all
structured inputs below already exist in `studentCoursework.listForStudent` and
the dashboard's recent-feedback feed, with two known gaps called out at the end.

## Inputs the generator needs

- **Today's calendar events** for the student's section (from the classroom
  calendar — `LECTURE`/`LAB`/`ASSESSMENT` entries with a title/topic).
- **This week's remaining calendar events** (today → Saturday) of type
  `ASSESSMENT`.
- **This student's coursework list**
  (`studentCoursework.listForStudent`): per assignment, type, deadline, status,
  `submittedAt`, and action/href.
- **Recently graded items** for this student (the same feed that powers
  "Recent feedback").

## Clause rules, in priority order

1. **Today-in-class** (lead sentence, no button): if a `LECTURE`/`LAB` event
   exists today → *"We're covering {topic} today in class."* If none meets
   today but one meets **tomorrow**, use that day instead → *"We're covering
   {topic} tomorrow in class."* (don't drop straight to the "later this week"
   wording for a class that's one day out — only fall back to omitting the
   clause entirely if nothing meets today or tomorrow).
2. **Assessment callout** (always gets the "Are you ready?" chip, never
   attached to a lecture): look for the nearest `ASSESSMENT` event from today
   through end of week.
   - If it's **today** → *"There's a {quiz/exam} on {topic} today in class."*
   - If it's **later this week** → *"Later this week, there's a {quiz/exam}
     on {topic}."*
   - Chip links to that assessment's study guide/review tool if one is linked
     to it; if none exists yet, omit the chip rather than link nowhere.
3. **Due soon reminder**: from coursework, filter `NOT_SUBMITTED` with
   deadline ≤ end of week, ranked by urgency (today > tomorrow > later this
   week). Cap at 2. *"Remember to submit {title} — it's due {relative
   time}."* + chip *"Submit {title}"*. (Deliberately doesn't claim "you
   haven't started" — see Known gaps.)
4. **Grades just released**: from the recent-feedback feed, items graded in
   the last ~3–4 days. *"Grades for {title} were just released."* + chip
   *"View grades for {title}"*.
5. **Opens/due later** (lower priority, fill if room): assignments opening or
   due later this week that aren't yet urgent. *"{title} is due {day}."* +
   chip *"Open {title}"*.

## Composition rules

- Cap the whole paragraph at **3–4 clauses total** (pick highest-priority
  ones first); don't list everything that's technically true.
- Target **2–3 lines of rendered text, and never more than 4** at the
  summary block's normal width — this is a line-count budget, not just a
  clause-count one: trim or drop lower-priority clauses if the chosen ones
  would wrap past 4 lines, even if that means saying less than the 3–4
  clause cap would technically allow.
- Every clause ends with its own terminal punctuation **before** its chip;
  the chip sits between that period and the next sentence's capital letter.
- If nothing qualifies at all, fall back to a quiet-state sentence rather
  than an empty box (same pattern as the daybook's "Nothing new" card).

## Known gaps

- **"Not started" vs. "in progress"** doesn't exist as real data for
  repo/issue assignments today — only binary submitted/not-submitted. Rule
  #3's wording ("Remember to submit…") is chosen to stay true for both
  cases rather than assert "not started," which would be wrong for a
  student who has pushed commits but not yet submitted.
- **"Are you ready?" needs somewhere to link** — assessments don't currently
  carry a study-guide/review-tool reference. That would need a new field
  before rule #2's chip could resolve to a real target.

## Implementation shape

This is deterministic template logic — no LLM needed. The inputs are already
structured and the output space is a small, fixed set of sentence shapes;
correctness and consistency matter more than variety. A plain
`generateWeekSummary(coursework, feedback, calendarEvents)` function in the
student dashboard loader is the natural home for it.
