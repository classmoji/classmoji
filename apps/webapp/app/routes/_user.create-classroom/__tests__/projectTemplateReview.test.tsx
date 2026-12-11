/**
 * The create wizard's Review step says, before the create, what the import's
 * plan and job say after it: a picked repository's Github Project template is
 * copied as it is, and may not work when the new classroom is in another
 * Github organization (`projectTemplateNotes`, `@classmoji/utils`).
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { projectTemplateNote, projectTemplateNotes } from '@classmoji/utils';
import StepReview from '../StepReview.tsx';

const REPOSITORIES = [
  { id: 'repo-1', title: 'Team Project', type: 'GROUP', has_project_template: true },
  { id: 'repo-2', title: 'hw1', type: 'INDIVIDUAL', has_project_template: false },
  // Holds a template, but only team repositories get boards.
  { id: 'repo-3', title: 'Solo', type: 'INDIVIDUAL', has_project_template: true },
  { id: 'repo-4', title: 'Capstone', type: 'GROUP', has_project_template: true },
];

const review = ({
  targetOrgId,
  picked = ['repo-1', 'repo-2', 'repo-3'],
}: {
  targetOrgId: string;
  picked?: string[];
}) =>
  renderToStaticMarkup(
    createElement(StepReview, {
      formValues: { git_org_id: targetOrgId, name: 'Web Dev', slug: 'web-dev', content_repo: '' },
      gitOrgs: [
        { id: 'org-source', login: 'school', avatar_url: null, classrooms: [] },
        { id: 'org-new', login: 'new-school', avatar_url: null, classrooms: [] },
      ],
      slugPreview: 'web-dev',
      importEnabled: true,
      sourceClassroom: {
        id: 'source-1',
        name: 'Source Class',
        is_owner: true,
        git_organization: { id: 'org-source', login: 'school' },
        repositories: REPOSITORIES,
      },
      selectedModules: new Map(picked.map(id => [id, { includeQuizzes: false }])),
      quizzesOffered: false,
      backgroundAvailable: false,
      onPro: true,
    })
  );

/** The note as the page shows it (the markup escapes its apostrophes). */
const shown = (titles: string[]) => projectTemplateNote(titles).replaceAll("'", '&#x27;');

describe('create wizard Review step: a copied Github Project template', () => {
  it('names the picked team repository, under its copy title, for another organization', () => {
    const html = review({ targetOrgId: 'org-new' });
    expect(html).toContain('data-testid="review-notes"');
    // Not the individual repository with a template, nor the one without.
    expect(html).toContain(shown(['team-project']));
  });

  it('is one note for several team repositories, naming the ones the import names', () => {
    // Ticked in another order than the source lists them: the plan and the
    // import get them in the ticked order, and the rule sorts by title.
    const html = review({ targetOrgId: 'org-new', picked: ['repo-4', 'repo-3', 'repo-1'] });
    expect(html.match(/Github Project template/g)).toHaveLength(1);
    const asImported = projectTemplateNotes({
      sourceOrganizationId: 'org-source',
      target: { provider: 'GITHUB', organizationId: 'org-new' },
      repositories: [
        { title: 'capstone', type: 'GROUP', hasProjectTemplate: true },
        { title: 'solo', type: 'INDIVIDUAL', hasProjectTemplate: true },
        { title: 'team-project', type: 'GROUP', hasProjectTemplate: true },
      ],
    });
    expect(asImported).toEqual([projectTemplateNote(['capstone', 'team-project'])]);
    expect(html).toContain(asImported[0].replaceAll("'", '&#x27;'));
  });

  it('says nothing in the same organization, or with no team repository with a template picked', () => {
    expect(review({ targetOrgId: 'org-source' })).not.toContain('Github Project template');
    expect(review({ targetOrgId: 'org-new', picked: ['repo-2', 'repo-3'] })).not.toContain(
      'Github Project template'
    );
  });
});
