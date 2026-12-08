/**
 * The create wizard's Review step says, before the create, what the import's
 * plan and job say after it: a picked repository's Github Project template is
 * copied as it is, and may not work when the new classroom is in another
 * Github organization (`projectTemplateNotes`, `@classmoji/utils`).
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { projectTemplateNote } from '@classmoji/utils';
import StepReview from '../StepReview.tsx';

const REPOSITORIES = [
  { id: 'repo-1', title: 'Team Project', type: 'GROUP', has_project_template: true },
  { id: 'repo-2', title: 'hw1', type: 'INDIVIDUAL', has_project_template: false },
];

const review = ({
  targetOrgId,
  picked = ['repo-1', 'repo-2'],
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
        name: 'CS 52',
        is_owner: true,
        git_organization: { id: 'org-source', login: 'school' },
        repositories: REPOSITORIES,
      },
      selectedModules: new Map(picked.map(id => [id, { includeQuizzes: false }])),
      quizzesOffered: false,
      onPro: true,
    })
  );

/** The note as the page shows it (the markup escapes its apostrophes). */
const shown = (title: string) => projectTemplateNote(title).replaceAll("'", '&#x27;');

describe('create wizard Review step: a copied Github Project template', () => {
  it('names the picked repository, under its copy title, for another organization', () => {
    const html = review({ targetOrgId: 'org-new' });
    expect(html).toContain('data-testid="project-template-notes"');
    expect(html).toContain(shown('team-project'));
    // Only the repository with a template.
    expect(html).not.toContain(shown('hw1'));
  });

  it('says nothing in the same organization, or when that repository is not picked', () => {
    expect(review({ targetOrgId: 'org-source' })).not.toContain('Github Project template');
    expect(review({ targetOrgId: 'org-new', picked: ['repo-2'] })).not.toContain(
      'Github Project template'
    );
  });
});
