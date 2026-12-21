/**
 * The LMS notices say the true thing for each case: one rate limit sentence
 * answers every limited request, a launch and a deep linking request alike,
 * and each deep linking refusal has its own sentence.
 */

import { describe, expect, it } from 'vitest';
import {
  LTI_NOTICES,
  ltiNotice,
  REPORT_CONFIRM_PATTERN,
  REPORT_CONFIRM_WORD,
  reportConfirmed,
  STUDENT_VIEW_NOTES,
  studentViewCauseOf,
  studentViewNoteText,
  withStudentViewNote,
} from '../ltiNotices.ts';

describe('LTI notices', () => {
  it('a rate limit names neither a launch nor items', () => {
    const { title, body } = LTI_NOTICES.busy;
    expect(`${title} ${body}`).not.toMatch(/launch|item/i);
  });

  it('an act-as launch says to stop acting, not to open it again as it was', () => {
    const { title, body } = LTI_NOTICES.act_as;
    expect(`${title} ${body}`).toMatch(/acting as/i);
    expect(body).toMatch(/^Stop acting as them, then /);
    expect(ltiNotice('act_as')).toBe(LTI_NOTICES.act_as);
    expect(ltiNotice('act_as')).not.toBe(LTI_NOTICES.refused);
  });

  it('a course set up without the act-as field says who can fix it, not to open it again', () => {
    const { title, body } = LTI_NOTICES.misconfigured;
    expect(title).toBe("Classmoji isn't set up correctly in this course");
    // Instructors get it too: the fix for them, then the advice for everyone else.
    expect(body).toMatch(/^If you teach this course, add the masquerading_user custom field /);
    expect(body).toMatch(/Otherwise, tell your instructor\.$/);
    expect(`${title} ${body}`).not.toMatch(/again/i);
    expect(ltiNotice('misconfigured')).toBe(LTI_NOTICES.misconfigured);
  });

  it('a launch with no course role says the enrollment, not to open it again', () => {
    const { title, body } = LTI_NOTICES.not_enrolled;
    expect(title).toBe("You're not enrolled in this course");
    expect(body).toBe('If your enrollment ended, ask your instructor.');
    expect(ltiNotice('not_enrolled')).toBe(LTI_NOTICES.not_enrolled);
  });

  it('each deep linking refusal has its own title', () => {
    const reasons = [
      'deep_link_learner',
      'deep_link_unsupported',
      'deep_link_unreadable',
      'deep_link_not_set_up',
      'deep_link_not_approved',
      'deep_link_not_proven',
      'deep_link_wrong_address',
      'deep_link_refused',
    ] as const;
    const titles = reasons.map(reason => LTI_NOTICES[reason].title);
    expect(new Set(titles).size).toBe(reasons.length);
  });

  it('an unknown reason reads as refused', () => {
    expect(ltiNotice('nope')).toBe(LTI_NOTICES.refused);
  });

  it('the Student View note is a fixed value per cause on the landing path, kept with its query', () => {
    expect(withStudentViewNote('/admin/c/dashboard', 'browser')).toBe(
      '/admin/c/dashboard?lti_note=student_view_browser'
    );
    expect(withStudentViewNote('/teacher/c/pages/p?x=1#top', 'class_not_open')).toBe(
      '/teacher/c/pages/p?x=1&lti_note=student_view_class_not_open#top'
    );
    for (const cause of Object.keys(STUDENT_VIEW_NOTES) as (keyof typeof STUDENT_VIEW_NOTES)[]) {
      const search = withStudentViewNote('/a?b=c', cause).slice('/a'.length);
      expect(studentViewNoteText(search)).toBe(STUDENT_VIEW_NOTES[cause]);
    }
    expect(studentViewNoteText('?lti_note=other')).toBeNull();
    expect(studentViewNoteText('?lti_note=student_view_toString')).toBeNull();
    expect(studentViewNoteText('')).toBeNull();
  });

  it('only the browser cause blames the browser', () => {
    for (const [cause, text] of Object.entries(STUDENT_VIEW_NOTES)) {
      expect(/browser|Chrome|Safari/.test(text)).toBe(cause === 'browser');
    }
    expect(new Set(Object.values(STUDENT_VIEW_NOTES)).size).toBe(
      Object.keys(STUDENT_VIEW_NOTES).length
    );
  });

  it('a notice reason names its cause only when it has a line of its own', () => {
    expect(studentViewCauseOf('class_not_open')).toBe('class_not_open');
    expect(studentViewCauseOf('not_set_up')).toBe('not_set_up');
    expect(studentViewCauseOf('ask_instructor')).toBe('ask_instructor');
    expect(studentViewCauseOf('browser')).toBeNull();
    expect(studentViewCauseOf('expired')).toBeNull();
    expect(studentViewCauseOf('toString')).toBeNull();
  });
});

describe("the confirm word of “This isn't my account”", () => {
  // A browser reads a `pattern` as the whole value, under the `v` flag.
  const pageAccepts = (value: string) =>
    new RegExp(`^(?:${REPORT_CONFIRM_PATTERN})$`, 'v').test(value);

  it('the page and the server take the same values', () => {
    const values = [
      REPORT_CONFIRM_WORD,
      ' Unlink ',
      'UNLINK',
      '\tunlink\n',
      'unlin',
      'unlinked',
      'un link',
      'unlink unlink',
      '',
      ' ',
    ];
    for (const value of values) expect(pageAccepts(value)).toBe(reportConfirmed(value));
    expect(values.filter(reportConfirmed)).toEqual(['unlink', ' Unlink ', 'UNLINK', '\tunlink\n']);
    expect(reportConfirmed(null)).toBe(false);
  });
});
