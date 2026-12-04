/**
 * Submission feedback on the web: the wording of a refused feedback place
 * and the shape staff screens receive a submission's feedback in. Pure and
 * browser-safe (loaders, actions and components all import it); the rules
 * themselves live in @classmoji/utils (`feedbackPlaceRefusal`) and the
 * submission feedback service.
 */
import {
  SUBMISSION_FEEDBACK_MAX_CHARS,
  type FeedbackPlace,
  type FeedbackPlaceRefusal,
} from '@classmoji/utils';
import type { StaffFeedbackRead } from '@classmoji/services';
import type { GitTerms } from '~/utils/gitWeb';

/** The sentence an assignment form shows for a refused feedback place. */
export const feedbackPlaceRefusalMessage = (
  reason: FeedbackPlaceRefusal,
  terms: Pick<GitTerms, 'issue' | 'anIssue'>
): string => {
  switch (reason) {
    case 'not_repo':
      return 'Only repository assignments have a place for feedback.';
    case 'issue_needs_issue_mode':
      return `Feedback on the ${terms.issue} needs an assignment submitted by closing ${terms.anIssue}.`;
    default:
      return `Pick where feedback goes: In Classmoji or the assignment’s ${terms.issue}.`;
  }
};

/** The longest feedback text, as copy ("10,000"). */
export const SUBMISSION_FEEDBACK_MAX_LABEL = SUBMISSION_FEEDBACK_MAX_CHARS.toLocaleString('en-US');

/**
 * One submission's in-app feedback as a staff screen receives it. The text
 * is there only when the assignment's feedback goes In Classmoji (a text
 * left from an earlier place stays on the server), and not on the viewer's
 * own submission while its grades are unreleased (`withheld`): a staff
 * member who is also its student reads it once released, as the student
 * does, and never writes it (the service refuses that as `self`).
 */
export interface StaffFeedbackView {
  text: string | null;
  authorName: string | null;
  /** ISO time of the last change. */
  updatedAt: string | null;
  /** The viewer is the submission's student, or on its team: never an editor. */
  isOwnSubmission: boolean;
  /** The viewer's own submission while its grades are unreleased. */
  withheld: boolean;
}

/**
 * The staff view of one submission's feedback from the service's read, or
 * null when the place is not In Classmoji or the submission was not read
 * (not in the classroom).
 */
export const staffFeedbackView = (
  place: FeedbackPlace | string | null | undefined,
  read: StaffFeedbackRead | null | undefined
): StaffFeedbackView | null => {
  if (place !== 'IN_APP' || !read) return null;
  const feedback = read.withheld ? null : read.feedback;
  return {
    text: feedback?.body ?? null,
    authorName: feedback?.author?.name ?? null,
    updatedAt: feedback ? new Date(feedback.updatedAt).toISOString() : null,
    isOwnSubmission: read.isOwnSubmission,
    withheld: read.withheld,
  };
};
