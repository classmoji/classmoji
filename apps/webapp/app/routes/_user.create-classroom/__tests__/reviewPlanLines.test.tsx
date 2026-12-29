/**
 * The create wizard's Review step shows the lines an agent's dry run gives for
 * the same selection, from the same function (`importPlanLines`,
 * `@classmoji/services/import-plan-lines`): the quizzes the selection leaves
 * behind and what would bring them, and the template copies' lines.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LEXICON_LEFT_NOTE } from '@classmoji/services/import-progress';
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
  lexicon: false,
  duplicateTemplates: false,
};

const review = ({
  picked,
  selections = {},
  source = SOURCE,
  quizzesOffered = true,
  backgroundAvailable = true,
  orgId = 'org-new',
  noRepositories = false,
}: {
  picked: Array<[string, boolean]>;
  selections?: Partial<typeof SELECTIONS>;
  source?: typeof SOURCE;
  quizzesOffered?: boolean;
  backgroundAvailable?: boolean;
  orgId?: string;
  noRepositories?: boolean;
}) =>
  renderToStaticMarkup(
    createElement(StepReview, {
      formValues: { git_org_id: orgId, name: 'Web Dev', slug: 'web-dev', content_repo: '' },
      gitOrgs: [{ id: 'org-new', login: 'new-school', avatar_url: null, classrooms: [] }],
      slugPreview: 'web-dev',
      importEnabled: true,
      sourceClassroom: source,
      selectedModules: new Map(picked.map(([id, includeQuizzes]) => [id, { includeQuizzes }])),
      importSelections: { ...SELECTIONS, ...selections },
      quizzesOffered,
      backgroundAvailable,
      onPro: true,
      noRepositories,
    })
  );

/** A line as the page shows it (the markup escapes apostrophes). */
const shown = (line: string) => line.replaceAll("'", '&#x27;');

describe('create wizard Review step: classroom details', () => {
  it('says students need no Github account when the box was ticked, and only then', () => {
    const line = 'Students don’t need a Github account';
    expect(review({ picked: [], noRepositories: true })).toContain(line);
    expect(review({ picked: [] })).not.toContain(line);
  });
});

describe('create wizard Review step: the quizzes a selection leaves behind', () => {
  it('names each cause and what would bring them, as the plan does', () => {
    const html = review({ picked: [['R1', false]] });
    expect(html).toContain('data-testid="review-notes"');
    // Nothing in the selection copies quizzes: every one outside R1 comes with
    // the modules.
    expect(html).toContain(
      shown(
        "Quizzes not copied: 6 of the source's 6: 3 on repositories picked without their quizzes " +
          '(include their quizzes); 3 outside the picked repositories (copy the modules).'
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
          '(leave out its feature and appearance settings); 1 placed in modules (also copy the ' +
          'modules).'
      )
    );
  });

  it('one repository with its quizzes, one without, the switch copied off: the other advice needs the switch step too', () => {
    const html = review({
      picked: [
        ['R1', true],
        ['R2', false],
      ],
      selections: { features: true },
      source: {
        ...SOURCE,
        quizzes_enabled: false,
        repositories: [
          SOURCE.repositories[0],
          { ...SOURCE.repositories[1], _count: { assignments: 1, quizzes: 2 } },
        ],
      },
    });
    expect(html).toContain(
      shown(
        "Quizzes not copied: 8 of the source's 8: 5 kept off by the source's quizzes switch " +
          '(leave out its feature and appearance settings); 2 on repositories picked without ' +
          'their quizzes (also include their quizzes); 1 placed in modules (also copy the modules).'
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

  it("names a template in a third organization, and not the plan's general line", () => {
    const html = review({
      picked: [
        ['R1', true],
        ['R2', true],
      ],
      selections: { duplicateTemplates: true, modules: true },
    });
    expect(html).toContain(shown(unreadable));
    // R1's template is read: the plan says what only the copy finds; the
    // Review step does not (nothing to act on).
    expect(html).not.toContain(shown(TEMPLATE_COPY_PLAN_NOTE));
  });

  it('says nothing of templates without the copies, the background, a repository or an organization picked', () => {
    const none = (html: string) => {
      expect(html).not.toContain(shown(unreadable));
      expect(html).not.toContain(shown(TEMPLATE_COPY_PLAN_NOTE));
    };
    none(review({ picked: [['R2', true]] }));
    none(
      review({
        picked: [['R2', true]],
        selections: { duplicateTemplates: true },
        backgroundAvailable: false,
      })
    );
    none(review({ picked: [], selections: { duplicateTemplates: true, modules: true } }));
    // No organization chosen yet: nowhere for the copies to go.
    none(
      review({
        picked: [['R2', true]],
        selections: { duplicateTemplates: true },
        orgId: 'not-chosen',
      })
    );
    // The same selection with the organization chosen gives the line.
    expect(review({ picked: [['R2', true]], selections: { duplicateTemplates: true } })).toContain(
      shown(unreadable)
    );
  });

  it('shows no notes block when every template is one the import can read', () => {
    // R1's template is the source's own; its quizzes come, with the modules.
    const html = review({
      picked: [['R1', true]],
      selections: { duplicateTemplates: true, modules: true },
    });
    expect(html).not.toContain('data-testid="review-notes"');
    expect(html).not.toContain(shown(TEMPLATE_COPY_PLAN_NOTE));
  });

  it('shows no notes block when there is nothing to say', () => {
    expect(review({ picked: [['R1', true]], selections: { modules: true } })).not.toContain(
      'data-testid="review-notes"'
    );
  });

  it('keeps a long template reference inside the block', () => {
    const html = review({
      picked: [['R2', true]],
      selections: { duplicateTemplates: true },
      source: {
        ...SOURCE,
        repositories: [{ ...SOURCE.repositories[1], template: `elsewhere/${'x'.repeat(120)}` }],
      },
    });
    expect(html).toMatch(/data-testid="review-notes" class="[^"]*break-words/);
  });
});

describe('create wizard Review step: pages copied without the lexicon', () => {
  const counts = (lexicon_terms: number, pages = 3) => ({
    pages,
    slides: 0,
    modules: 0,
    forms: 0,
    calendar_events: 0,
    emoji_mappings: 0,
    letter_grade_mappings: 0,
    lexicon_terms,
  });
  const withTerms = (lexicon_terms: number, pages = 3) =>
    ({ ...SOURCE, _count: counts(lexicon_terms, pages) }) as typeof SOURCE;
  const note = shown(LEXICON_LEFT_NOTE);

  it('says the term marks are dropped when the pages come and the lexicon does not', () => {
    const html = review({
      picked: [['R1', true]],
      selections: { pages: true, modules: true },
      source: withTerms(4),
    });
    expect(html).toContain('data-testid="review-notes"');
    expect(html).toContain(note);
  });

  it('says nothing for a source with terms and no pages, the Pages switch on', () => {
    expect(
      review({
        picked: [['R1', true]],
        selections: { pages: true, modules: true },
        source: withTerms(4, 0),
      })
    ).not.toContain(note);
  });

  it('says nothing with the lexicon copied, no pages, no terms or no background', () => {
    const base = { picked: [['R1', true]] as Array<[string, boolean]> };
    expect(
      review({
        ...base,
        selections: { pages: true, lexicon: true, modules: true },
        source: withTerms(4),
      })
    ).not.toContain(note);
    expect(
      review({ ...base, selections: { lexicon: false, modules: true }, source: withTerms(4) })
    ).not.toContain(note);
    expect(
      review({ ...base, selections: { pages: true, modules: true }, source: withTerms(0) })
    ).not.toContain(note);
    expect(
      review({
        ...base,
        selections: { pages: true, modules: true },
        source: withTerms(4),
        backgroundAvailable: false,
      })
    ).not.toContain(note);
  });

  it('lists the lexicon terms among what is copied', () => {
    const html = review({
      picked: [['R1', true]],
      selections: { pages: true, lexicon: true },
      source: withTerms(4),
    });
    expect(html).toContain('lexicon terms (4)');
  });
});
