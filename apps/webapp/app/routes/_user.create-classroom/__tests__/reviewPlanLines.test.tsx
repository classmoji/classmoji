/**
 * The create wizard's Review step shows the lines an agent's dry run gives for
 * the same selection, from the same function (`importPlanLines`,
 * `@classmoji/services/import-plan-lines`): the quizzes the selection leaves
 * behind and what would bring them, and the template copies' lines.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TEMPLATE_COPY_PLAN_NOTE } from '@classmoji/utils';
import StepReview from '../StepReview.tsx';

// R1 has three quizzes (one in no module, two placed); on no repository, two
// in no module and one placed. Six in all.
const SOURCE = {
  id: 'source-1',
  name: 'Source Class',
  is_owner: true,
  git_organization: { id: 'org-source', login: 'school', provider: 'GITHUB' },
  quizzes_enabled: true,
  quizzes_in_no_module: 2,
  placed_quizzes_without_repository: 1,
  repositories: [
    {
      id: 'R1',
      title: 'hw1',
      type: 'INDIVIDUAL',
      template: 'school/hw1',
      _count: { assignments: 1, quizzes: 3 },
      quizzes_in_no_module: 1,
    },
    {
      id: 'R2',
      title: 'lab',
      type: 'INDIVIDUAL',
      template: 'elsewhere/lab',
      _count: { assignments: 1, quizzes: 0 },
      quizzes_in_no_module: 0,
    },
  ],
};

const SELECTIONS = {
  grading: true,
  gradeScales: true,
  tokens: true,
  features: false,
  aiConfig: true,
  apiKeys: false,
  calendar: false,
  pages: false,
  slides: false,
  modules: false,
  forms: false,
  duplicateTemplates: false,
};

const review = ({
  picked,
  selections = {},
  source = SOURCE,
  quizzesOffered = true,
  backgroundAvailable = true,
}: {
  picked: Array<[string, boolean]>;
  selections?: Partial<typeof SELECTIONS>;
  source?: typeof SOURCE;
  quizzesOffered?: boolean;
  backgroundAvailable?: boolean;
}) =>
  renderToStaticMarkup(
    createElement(StepReview, {
      formValues: { git_org_id: 'org-new', name: 'Web Dev', slug: 'web-dev', content_repo: '' },
      gitOrgs: [{ id: 'org-new', login: 'new-school', avatar_url: null, classrooms: [] }],
      slugPreview: 'web-dev',
      importEnabled: true,
      sourceClassroom: source,
      selectedModules: new Map(picked.map(([id, includeQuizzes]) => [id, { includeQuizzes }])),
      importSelections: { ...SELECTIONS, ...selections },
      quizzesOffered,
      backgroundAvailable,
      onPro: true,
    })
  );

/** A line as the page shows it (the markup escapes apostrophes). */
const shown = (line: string) => line.replaceAll("'", '&#x27;');

describe('create wizard Review step: the quizzes a selection leaves behind', () => {
  it('names each cause and what would bring them, as the plan does', () => {
    const html = review({ picked: [['R1', false]] });
    expect(html).toContain('data-testid="review-notes"');
    expect(html).toContain(
      shown(
        "Quizzes not copied: 6 of the source's 6: 3 on repositories picked without their quizzes " +
          '(pick them with their quizzes); 1 placed in modules (copy the modules); 2 in no module ' +
          '(pick a repository with its quizzes, or copy the modules).'
      )
    );
  });

  it("credits the source's switch, copied with the feature settings, only with what the rest would copy", () => {
    const html = review({
      picked: [['R1', true]],
      selections: { features: true },
      source: { ...SOURCE, quizzes_enabled: false },
    });
    expect(html).toContain(
      shown(
        "Quizzes not copied: 6 of the source's 6: 5 kept off by the source's quizzes switch " +
          '(leave out its feature and appearance settings); 1 placed in modules (copy the modules).'
      )
    );
  });

  it('says nothing when every quiz comes', () => {
    const html = review({ picked: [['R1', true]], selections: { modules: true } });
    expect(html).not.toContain('Quizzes not copied');
  });

  it('says nothing for a selection that asks for no coursework, or where quizzes are not offered', () => {
    expect(review({ picked: [], selections: { pages: true } })).not.toContain('Quizzes not copied');
    expect(review({ picked: [['R1', false]], quizzesOffered: false })).not.toContain(
      'Quizzes not copied'
    );
  });
});

describe('create wizard Review step: the template copies', () => {
  const unreadable =
    'template elsewhere/lab: not readable from new-school — keeping the original link';

  it("names a template in a third organization, after the plan's one line for the ones it reads", () => {
    const html = review({
      picked: [
        ['R1', true],
        ['R2', true],
      ],
      selections: { duplicateTemplates: true, modules: true },
    });
    expect(html).toContain(shown(TEMPLATE_COPY_PLAN_NOTE));
    expect(html).toContain(shown(unreadable));
    expect(html.indexOf(shown(TEMPLATE_COPY_PLAN_NOTE))).toBeLessThan(
      html.indexOf(shown(unreadable))
    );
  });

  it('gives only the unreadable one when no template is read', () => {
    const html = review({ picked: [['R2', true]], selections: { duplicateTemplates: true } });
    expect(html).toContain(shown(unreadable));
    expect(html).not.toContain(shown(TEMPLATE_COPY_PLAN_NOTE));
  });

  it('says nothing of templates without the copies, the background, or a repository picked', () => {
    const lines = [shown(unreadable), shown(TEMPLATE_COPY_PLAN_NOTE)];
    const none = (html: string) => lines.forEach(line => expect(html).not.toContain(line));
    none(review({ picked: [['R2', true]] }));
    none(
      review({
        picked: [['R2', true]],
        selections: { duplicateTemplates: true },
        backgroundAvailable: false,
      })
    );
    none(review({ picked: [], selections: { duplicateTemplates: true, modules: true } }));
  });

  it('shows no notes block when there is nothing to say', () => {
    expect(review({ picked: [['R1', true]], selections: { modules: true } })).not.toContain(
      'data-testid="review-notes"'
    );
  });
});
