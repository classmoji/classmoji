// @vitest-environment jsdom
/**
 * A REPO assignment's module-tree leaf now opens the in-app windowed
 * instructions screen (resolveRepoAssignmentHref), never the git host
 * directly — one of the three choke points that used to each compute
 * `issueUrl ?? repoUrl` on their own. See studentCoursework.service.test.ts
 * and UpNextCard's own tests for the other two.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('~/components/features/pages', () => ({ PageLink: () => null }));

const { buildAssignmentLeaf } = await import('../studentTree');

const CTX = {
  classSlug: 'cs52',
  slidesUrl: 'https://slides.example',
  pagesUrl: 'https://pages.example',
  gitOrgLogin: 'cs52-org',
};

const ASSIGNMENT = {
  id: 'a-1',
  title: 'Lab 1',
  repository_id: 'repo-1',
  repository: { type: 'INDIVIDUAL' },
  student_deadline: null,
  weight: 100,
  is_published: true,
  pages: [],
  slides: [],
};

describe('buildAssignmentLeaf href', () => {
  it('opens the in-app instructions screen once this student has an issue', () => {
    const ra = {
      status: 'OPEN',
      provider_issue_number: 7,
      git_repo: { name: 'lab-1-ada', classroom: { git_organization: { login: 'cs52-org' } } },
    };
    expect(buildAssignmentLeaf(ASSIGNMENT, ra, CTX).href).toBe(
      '/student/cs52/assignments/a-1?from=modules'
    );
  });

  it('opens the in-app instructions screen from the repo alone (push mode, no issue)', () => {
    const ra = {
      status: 'OPEN',
      provider_issue_number: null,
      git_repo: { name: 'lab-1-ada', classroom: { git_organization: { login: 'cs52-org' } } },
    };
    expect(buildAssignmentLeaf(ASSIGNMENT, ra, CTX).href).toBe(
      '/student/cs52/assignments/a-1?from=modules'
    );
  });

  it('follows the role prefix the tree happens to render under', () => {
    const ra = {
      status: 'OPEN',
      provider_issue_number: 7,
      git_repo: { name: 'lab-1-ada', classroom: { git_organization: { login: 'cs52-org' } } },
    };
    expect(buildAssignmentLeaf(ASSIGNMENT, ra, { ...CTX, rolePrefix: 'teacher' }).href).toBe(
      '/teacher/cs52/assignments/a-1?from=modules'
    );
  });

  it('carries no link once neither a repo nor an issue url resolves', () => {
    expect(buildAssignmentLeaf(ASSIGNMENT, undefined, CTX).href).toBeUndefined();
  });

  it('keeps the no-team state undefined even once a submission exists', () => {
    const ra = {
      status: 'OPEN',
      provider_issue_number: 7,
      git_repo: { name: 'lab-1-ada', classroom: { git_organization: { login: 'cs52-org' } } },
    };
    const ctx = {
      ...CTX,
      selfFormedByRepositoryId: {
        'repo-1': { slug: 'repo-1', hasTeam: false, deadlinePassed: false },
      },
    };
    expect(buildAssignmentLeaf(ASSIGNMENT, ra, ctx).href).toBeUndefined();
  });
});
