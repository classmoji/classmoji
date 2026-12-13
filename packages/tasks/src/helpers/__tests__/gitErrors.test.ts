import { describe, expect, it } from 'vitest';
import { ClassmojiService } from '@classmoji/services';
import {
  appPermissionDeniedMessage,
  isAppPermissionDenied,
  isPushRejected,
  isRepoNotFound,
  isRepoOwnerConflict,
  isUserSuspended,
  repoMissingMessage,
  repoNameTakenMessage,
  repoNameTooLongMessage,
  templateNotFoundMessage,
} from '../gitErrors.ts';
import { isTransientGitError } from '../gitRetry.ts';

// Messages from failed prod runs.
const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { name: 'HttpError', status });
const gitError = (message: string) => Object.assign(new Error(message), { name: 'GitError' });

const PERMISSION_DENIED = httpError(
  403,
  'Resource not accessible by integration - https://docs.github.com/rest/collaborators/collaborators#add-a-repository-collaborator'
);
const TEMPLATE_GONE = gitError(
  "remote: Repository not found.\nfatal: repository 'https://github.com/acme/tp3-template.git/' not found"
);

describe('isAppPermissionDenied', () => {
  it('recognises Github refusing the app in the org', () => {
    expect(isAppPermissionDenied(PERMISSION_DENIED)).toBe(true);
  });

  it('does not take other errors for it', () => {
    expect(isAppPermissionDenied(httpError(403, 'API rate limit exceeded'))).toBe(false);
    expect(isAppPermissionDenied(httpError(404, 'Not Found'))).toBe(false);
    expect(isAppPermissionDenied(httpError(500, 'Resource not accessible by integration'))).toBe(
      false
    );
    expect(isAppPermissionDenied(undefined)).toBe(false);
  });

  it('is not retried', () => {
    expect(isTransientGitError(PERMISSION_DENIED)).toBe(false);
  });
});

describe('isRepoNotFound', () => {
  it('recognises a template git cannot find', () => {
    expect(isRepoNotFound(TEMPLATE_GONE)).toBe(true);
  });

  it('does not take a network failure for it', () => {
    expect(
      isRepoNotFound(
        gitError(
          "fatal: unable to access 'https://github.com/acme/hw1.git/': Failed to connect to github.com port 443"
        )
      )
    ).toBe(false);
    expect(isRepoNotFound(new Error('boom'))).toBe(false);
  });

  // prod, Oct 2026: the student repository, just created, was "not found", and
  // the run told the instructor their (fine) template was missing.
  const NEW_REPO_NOT_YET_VISIBLE = gitError(
    "remote: Repository not found.\nfatal: repository 'https://github.com/UCSE-Programacion-2/ejercitacion-eventos-y-formularios-en-react-AlvaroLucas778.git/' not found\n"
  );

  it('with a repository, only when git named that one', () => {
    expect(isRepoNotFound(TEMPLATE_GONE, 'acme/tp3-template')).toBe(true);
    expect(isRepoNotFound(TEMPLATE_GONE, 'ACME/TP3-Template')).toBe(true);
    expect(isRepoNotFound(TEMPLATE_GONE, 'acme/tp3')).toBe(false);
    expect(
      isRepoNotFound(
        NEW_REPO_NOT_YET_VISIBLE,
        'UCSE-Programacion-2/Ejercitacion-Eventos-y-Formularios-en-React'
      )
    ).toBe(false);
    expect(
      isRepoNotFound(
        gitError(
          "remote: Repository not found.\nfatal: repository 'https://gitlab.example.edu/cs/2026/lab-1' not found"
        ),
        'cs/2026/lab-1'
      )
    ).toBe(true);
  });
});

describe('messages', () => {
  it('say what to fix and where', () => {
    expect(appPermissionDeniedMessage('esih-classroom', 'tp2-ada')).toContain(
      'esih-classroom/tp2-ada'
    );
    expect(appPermissionDeniedMessage('esih-classroom', 'tp2-ada')).toContain('run Sync');
    expect(templateNotFoundMessage('acme/tp3-template')).toContain('acme/tp3-template');
  });
});

describe('isUserSuspended', () => {
  it('recognises Github refusing a suspended collaborator', () => {
    expect(
      isUserSuspended(
        httpError(
          422,
          'Validation Failed: {"resource":"Repository","code":"custom","message":"User is suspended"} - https://docs.github.com/rest/reference/repos#add-a-repository-collaborator'
        )
      )
    ).toBe(true);
  });

  it('does not take other errors for it', () => {
    expect(isUserSuspended(httpError(422, 'Validation Failed'))).toBe(false);
    expect(isUserSuspended(httpError(403, 'User is suspended'))).toBe(false);
    expect(isUserSuspended(null)).toBe(false);
  });
});

describe('isRepoOwnerConflict', () => {
  it("recognises the gitRepo service's own refusal, and nothing shaped like it", () => {
    const { GitRepoOwnerConflictError } = ClassmojiService.gitRepo;
    expect(isRepoOwnerConflict(new GitRepoOwnerConflictError('lab-ada'))).toBe(true);
    expect(
      isRepoOwnerConflict(
        Object.assign(new Error('lab-ada is not this student'), {
          name: 'GitRepoOwnerConflictError',
          code: 'GIT_REPO_OWNER_CONFLICT',
        })
      )
    ).toBe(false);
    expect(isRepoOwnerConflict(undefined)).toBe(false);
  });
});

describe('isPushRejected', () => {
  it('recognises a push the remote branch has moved past', () => {
    expect(
      isPushRejected(
        gitError(
          "To https://github.com/acme/lab-ada.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to 'https://github.com/acme/lab-ada.git'"
        )
      )
    ).toBe(true);
    expect(
      isPushRejected(gitError(' ! [rejected]        feedback -> feedback (non-fast-forward)'))
    ).toBe(true);
  });

  it('recognises two pushes landing at the same moment', () => {
    expect(
      isPushRejected(
        gitError(
          " ! [remote rejected] main -> main (cannot lock ref 'refs/heads/main': is at 1a2b3c but expected 000000)"
        )
      )
    ).toBe(true);
  });

  it("does not take a hook's or a protected branch's refusal for it", () => {
    expect(
      isPushRejected(gitError(' ! [remote rejected] main -> main (protected branch hook declined)'))
    ).toBe(false);
    expect(isPushRejected(gitError(' ! [remote rejected] main -> main (fetch first)'))).toBe(false);
    expect(isPushRejected(new Error('boom'))).toBe(false);
    expect(isPushRejected(null)).toBe(false);
  });

  it('is not retried', () => {
    expect(isTransientGitError(gitError(' ! [rejected] main -> main (fetch first)'))).toBe(false);
  });
});

describe('repo name and missing repo messages', () => {
  it('a taken name: Sync first, then delete a leftover', () => {
    const message = repoNameTakenMessage(['lab-ada', 'lab-cs52-ada']);
    expect(message).toContain('lab-ada and lab-cs52-ada');
    expect(message.indexOf('Run Sync first')).toBeGreaterThan(-1);
    expect(message.indexOf('Run Sync first')).toBeLessThan(message.indexOf('delete'));
    expect(repoNameTakenMessage(['lab-team'], true)).toContain("not this team's");
  });

  it('a name too long: no class-specific name fits, and private support', () => {
    const message = repoNameTooLongMessage('lab-ada', 'lab-cs52-ada', 100);
    expect(message).toContain('no class-specific name fits');
    expect(message).toContain('lab-cs52-ada is longer than the 100 characters allowed');
    expect(message).toContain('privately at hello@classmoji.io');
    expect(message).not.toMatch(/feedback board/i);
  });

  it("a repo that can't be reached: restore it, or delete the record, then Sync", () => {
    const message = repoMissingMessage('lab-ada');
    expect(message).toContain("This student's repository, lab-ada, can't be reached");
    expect(message).toContain('the Classmoji app lost access to it');
    expect(message).toContain('does not make another');
    expect(message).toContain("Restore the repository (or the app's access to it)");
    expect(message).toContain("delete this student's repository on the repository's page");
    expect(message).toContain('also deletes the submissions and grades');
    expect(message).not.toMatch(/no longer in the organization/);
    expect(repoMissingMessage('lab-team', true)).toContain("This team's repository");
  });
});
