/**
 * Every write that can change a student's gradebook cell, or a page's
 * completion, queues the LMS grade passback (`ltiGradeQueue.ts`), or is
 * classified here with the reason it does not. A new writer of these tables
 * fails this test until someone decides.
 *
 * Read from disk: every `<client>.<model>.<write>(` on the Prisma client or a
 * transaction (`tx`, `prisma`, `db`, `client`, `getPrisma()`), comments left
 * out, in every app and package that writes the database, attributed to the
 * function it is in (a top-level declaration, or a class method). The models
 * are the ones a score is computed from: grades, submissions and their
 * extension hours, the emoji scale, the late penalty and quiz switch, quiz
 * attempts and waivers, hand-ins, team membership and team tags (a team's
 * grades are its members', and a tag names a team hand-in's teams),
 * the assignment and quiz columns a score depends on, deleted repositories
 * (their submissions go with them) and page checks.
 *
 *   queues   — the function itself calls a queue function (`queue…(`).
 *   callers  — it writes inside a caller's transaction; each named caller
 *              (`file#function`) calls a queue function after it commits.
 *   exempt   — no score can change, for the reason given.
 *
 * A check of the text, not of a run: the queueing itself is pinned by the
 * queue's and the passback's own tests.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, stripComments } from '@classmoji/utils/testing/route-actions';

type Entry = 'queues' | { callers: string[] } | { exempt: string };

const S = 'packages/services/src/classmoji';
const RUNNING =
  'a running attempt changes no grade: it never counts, and the zero rule asks only whether one has completed';
const NEW_CLASSROOM =
  'writes a classroom it is creating (or importing into, right after creating it): no learner can have launched from an LMS yet';

const SITES: Record<string, Entry> = {
  // ── Grades ──
  [`${S}/assignmentGrade.service.ts#addGrade`]: 'queues',
  [`${S}/assignmentGrade.service.ts#removeGrade`]: 'queues',
  [`${S}/assignmentGrade.service.ts#removeAllGrades`]: 'queues',
  [`${S}/assignmentGrade.service.ts#remapGradeEmojis`]: 'queues',
  [`${S}/assignmentGrade.service.ts#update`]: {
    exempt: "links a grade to its token reward's ledger row; never the grade itself",
  },
  'packages/services/src/helper/index.ts#removeGradeRowInScope': {
    callers: [
      'packages/services/src/helper/index.ts#addGradeToGitRepoAssignment',
      'packages/services/src/helper/index.ts#removeGradeFromGitRepoAssignment',
      `${S}/regradeRequest.service.ts#resolveRepo`,
    ],
  },

  // ── Submissions ──
  [`${S}/gitRepoAssignment.service.ts#create`]: 'queues',
  [`${S}/gitRepoAssignment.service.ts#recoverFromCreateConflict`]: {
    callers: [`${S}/gitRepoAssignment.service.ts#create`],
  },
  [`${S}/gitRepoAssignment.service.ts#recordPush`]: 'queues',
  [`${S}/gitRepoAssignment.service.ts#recordExistingPush`]: 'queues',
  [`${S}/gitRepoAssignment.service.ts#recordPushAfterExtension`]: 'queues',
  [`${S}/gitRepoAssignment.service.ts#update`]: 'queues',
  [`${S}/gitRepoAssignment.service.ts#close`]: 'queues',
  [`${S}/gitRepoAssignment.service.ts#reopen`]: 'queues',
  [`${S}/gitRepoAssignment.service.ts#setLateOverride`]: 'queues',
  [`${S}/gitRepoAssignment.service.ts#setLateOverrideForSubmission`]: 'queues',
  [`${S}/gitRepoAssignment.service.ts#setLateOverrideInClassroom`]: 'queues',
  [`${S}/gitRepoAssignment.service.ts#deleteById`]: {
    callers: [
      `${S}/gitRepoAssignment.service.ts#deleteWithSnapshot`,
      `${S}/gitRepoAssignment.service.ts#deleteForDeletedIssue`,
    ],
  },
  [`${S}/gitRepo.service.ts#deleteById`]: 'queues',
  [`${S}/gitRepo.service.ts#deleteInClassroom`]: 'queues',
  [`${S}/gitRepo.service.ts#deleteInClassroomWithSnapshot`]: 'queues',

  // ── Hand-ins ──
  [`${S}/assignmentSubmission.service.ts#submitOwn`]: 'queues',
  [`${S}/assignmentSubmission.service.ts#setGrade`]: 'queues',
  [`${S}/assignmentSubmission.service.ts#setLateOverride`]: 'queues',
  [`${S}/assignmentSubmission.service.ts#setFeedback`]: {
    exempt: 'the feedback text: no score reads it, and none is sent to an LMS',
  },

  // ── Extension hours ──
  [`${S}/token.service.ts#updateExtension`]: 'queues',
  [`${S}/token.service.ts#cancelPurchase`]: 'queues',
  [`${S}/token.service.ts#updateTransaction`]: 'queues',
  [`${S}/token.service.ts#appendToLedger`]: {
    exempt: 'a token gain or a reward: no extension hours, so no deadline moves',
  },

  // ── Scale and settings ──
  [`${S}/emojiMapping.service.ts#saveEmojiMapping`]: 'queues',
  [`${S}/emojiMapping.service.ts#deleteEmojiMapping`]: 'queues',
  [`${S}/emojiMapping.service.ts#replaceScale`]: 'queues',
  [`${S}/emojiMapping.service.ts#ensureDefaultScale`]: {
    exempt: `seeds a scale only where there is none; ${NEW_CLASSROOM}`,
  },
  [`${S}/classroom.service.ts#updateClassroomSettings`]: 'queues',
  [`${S}/classroom.service.ts#createWithSettings`]: { exempt: NEW_CLASSROOM },
  [`${S}/classroomCreate.service.ts#createGithub`]: { exempt: NEW_CLASSROOM },
  [`${S}/classroomCreate.service.ts#createGitlab`]: { exempt: NEW_CLASSROOM },
  [`${S}/classroomConfigImport.service.ts#importClassroomConfig`]: { exempt: NEW_CLASSROOM },
  [`${S}/importLinks.service.ts#placeStartPage`]: {
    exempt: 'the start page: no score',
  },
  [`${S}/importLinks.service.ts#orderImportedModuleAssignments`]: {
    exempt: "an assignment's place in its module: no score",
  },
  [`${S}/repositoryImport.service.ts#cloneQuizAssignment`]: { exempt: NEW_CLASSROOM },

  // ── Assignments and quizzes ──
  [`${S}/assignment.service.ts#updateWithPrevious`]: 'queues',
  [`${S}/assignment.service.ts#updateInClassroom`]: 'queues',
  [`${S}/assignment.service.ts#publish`]: 'queues',
  [`${S}/assignment.service.ts#releaseGrades`]: 'queues',
  [`${S}/assignment.service.ts#setReleaseNow`]: 'queues',
  [`${S}/assignment.service.ts#publishReleased`]: 'queues',
  [`${S}/assignment.service.ts#reorderInModuleTx`]: { exempt: 'position only: no score' },
  [`${S}/assignment.service.ts#moveToModuleTx`]: {
    exempt: 'module and position only, in the same classroom: no score',
  },
  [`${S}/assignment.service.ts#moveToModuleEndTx`]: {
    exempt: 'module and position only, in the same classroom: no score',
  },
  [`${S}/quiz.service.ts#update`]: 'queues',
  [`${S}/quizAssignment.service.ts#setQuizAssignmentPublished`]: 'queues',
  [`${S}/quizAssignment.service.ts#mirrorQuizFromAssignment`]: {
    callers: [
      `${S}/assignment.service.ts#updateWithPrevious`,
      `${S}/assignment.service.ts#updateInClassroom`,
      `${S}/quiz.service.ts#update`,
      `${S}/quizAssignment.service.ts#setQuizAssignmentPublished`,
    ],
  },

  // ── Quiz attempts ──
  [`${S}/quizGrading.service.ts#completeLocked`]: {
    callers: [
      `${S}/quizGrading.service.ts#completeWithEvaluation`,
      `${S}/quizGrading.service.ts#closeExpiredAttempt`,
      `${S}/quizChat.service.ts#admitStudentMessage`,
      `${S}/quizChat.service.ts#submitAtMessageLimit`,
    ],
  },
  [`${S}/quizGrading.service.ts#completeAtTurnLimit`]: {
    callers: [
      `${S}/quizChat.service.ts#admitStudentMessage`,
      `${S}/quizChat.service.ts#submitAtMessageLimit`,
    ],
  },
  [`${S}/quizGrading.service.ts#closeExpiredAttempt`]: 'queues',
  [`${S}/quizGrading.service.ts#presentQuestion`]: { exempt: RUNNING },
  [`${S}/quizGrading.service.ts#offerNextStep`]: { exempt: RUNNING },
  [`${S}/quizGrading.service.ts#writeProjection`]: { exempt: RUNNING },
  [`${S}/quizChat.service.ts#admitStudentMessage`]: 'queues',
  [`${S}/quizChat.service.ts#admitAction`]: { exempt: RUNNING },
  [`${S}/quizChat.service.ts#ensureConversation`]: { exempt: RUNNING },
  [`${S}/quizGradeAdjust.service.ts#applyAdjustmentInTx`]: {
    callers: [
      `${S}/quizGradeAdjust.service.ts#adjust`,
      `${S}/quizGradeAdjust.service.ts#revert`,
      `${S}/regradeRequest.service.ts#resolveQuiz`,
    ],
  },
  [`${S}/quizAttempt.service.ts#completeAttempt`]: 'queues',
  [`${S}/quizAttempt.service.ts#deleteAttempt`]: 'queues',
  [`${S}/quizAttempt.service.ts#clearForUser`]: 'queues',
  [`${S}/quizAttempt.service.ts#clearForUserAndQuiz`]: 'queues',
  [`${S}/quizAttempt.service.ts#createNew`]: { exempt: RUNNING },
  [`${S}/quizAttempt.service.ts#addMessage`]: { exempt: RUNNING },
  [`${S}/quizAttempt.service.ts#appendQuestionResult`]: { exempt: RUNNING },
  [`${S}/quizAttempt.service.ts#updateAgentConfig`]: { exempt: RUNNING },
  [`${S}/quizAttempt.service.ts#updateAttemptDurations`]: {
    exempt: 'time spent: no score reads it',
  },
  [`${S}/quizAttempt.service.ts#recordModalClosed`]: { exempt: 'time spent: no score reads it' },
  [`${S}/quizAttempt.service.ts#calculateAndApplyModalGap`]: {
    exempt: 'time spent: no score reads it',
  },
  [`${S}/quizAttempt.service.ts#restartQuizAttempt`]: {
    exempt: 'development only (refused outside NODE_ENV=development)',
  },
  [`${S}/quizLateWaiver.service.ts#setQuizLateWaiver`]: 'queues',
  'apps/webapp/app/routes/api.quiz-chat.session/session.server.ts#writeChatGrant': {
    exempt: "the chat session's grant: no score",
  },
  'apps/webapp/app/routes/api.quiz-chat.session/session.server.ts#recordTriggerSession': {
    exempt: "the chat session's id: no score",
  },

  // ── Teams and pages ──
  [`${S}/team.service.ts#deleteBySlug`]: 'queues',
  [`${S}/teamAdmin.service.ts#removeTeamTag`]: 'queues',
  [`${S}/teamTag.service.ts#create`]: {
    callers: [`${S}/teamAdmin.service.ts#addTeamTags`],
  },
  [`${S}/classroomMembership.service.ts#remove`]: 'queues',
  [`${S}/teamMembership.service.ts#addMemberToTeam`]: 'queues',
  [`${S}/teamMembership.service.ts#removeMemberFromTeam`]: 'queues',
  [`${S}/pageSections.service.ts#setChecked`]: 'queues',

  // ── Development only ──
  'apps/webapp/app/routes/registration/route.tsx#loader': {
    exempt: 'development auto-registration of seed data (refused in production)',
  },
};

const DIRS = [
  'apps/webapp/app',
  'apps/mcp/src',
  'apps/pages/app',
  'apps/slides/app',
  'apps/admin/app',
  'apps/collab/src',
  'apps/hook-station/src',
  'apps/ai-agent/src',
  'packages/services/src',
  'packages/tasks/src',
  'packages/auth/src',
];
const SKIP = /(__tests__|\.test\.|\.spec\.|\/tests?\/|node_modules|\/build\/|\/dist\/)/;

const RECEIVER = String.raw`(?:\btx|\bprisma|\bdb|\bclient|getPrisma\(\)|\((?:tx|db) \?\? getPrisma\(\)\))`;
const WRITE = new RegExp(
  RECEIVER +
    String.raw`\s*\.\s*(assignmentGrade|quizLateWaiver|quizAttempt|gitRepoAssignment|assignmentSubmission|tokenTransaction|emojiMapping|pageSectionCheck|classroomSettings|teamMembership|teamTag|assignment|quiz|gitRepo|team)\s*\.\s*(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)\s*\(`,
  'g'
);
/** A top-level declaration (`const x =`, `function x`) or a class method (`static async x(`). */
const DECLARATION =
  /^(?:export\s+)?(?:const|let)\s+(\w+)\s*(?::[^=\n]+)?=\s*(?:async\b|\(|<|function\b|\w+\s*=>)|^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^\s+(?:(?:static|private|public)\s+)*async\s+(\w+)\s*\(/gm;
const QUEUE_CALL = /\bqueue[A-Z]\w*\s*\(/;

/**
 * Which writes count: an assignment or quiz only when updated; a git repo or
 * a team only when deleted (their submissions and grades go with them).
 */
const counts = (model: string, op: string) =>
  model === 'assignment' || model === 'quiz'
    ? op.startsWith('update')
    : model === 'gitRepo' || model === 'team'
      ? op.startsWith('delete')
      : true;

interface Fn {
  key: string;
  body: string;
}

const files: string[] = [];
const walk = (dir: string) => {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    if (SKIP.test(path)) continue;
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.(ts|tsx|js|mjs)$/.test(name)) files.push(path);
  }
};
for (const dir of DIRS) walk(join(REPO_ROOT, dir));

const functions = new Map<string, Fn>();
const sites = new Map<string, Set<string>>();
for (const path of files) {
  const rel = relative(REPO_ROOT, path);
  const text = stripComments(readFileSync(path, 'utf8'));
  const decls = [...text.matchAll(DECLARATION)].map(m => ({
    at: m.index!,
    name: m[1] ?? m[2] ?? m[3]!,
  }));
  decls.forEach((decl, i) => {
    const key = `${rel}#${decl.name}`;
    const body = text.slice(decl.at, decls[i + 1]?.at ?? text.length);
    functions.set(key, { key, body: (functions.get(key)?.body ?? '') + body });
  });
  for (const m of text.matchAll(WRITE)) {
    if (!counts(m[1]!, m[2]!)) continue;
    const decl = decls.filter(d => d.at < m.index!).at(-1);
    const key = `${rel}#${decl?.name ?? '(module)'}`;
    const models = sites.get(key) ?? new Set<string>();
    models.add(`${m[1]}.${m[2]}`);
    sites.set(key, models);
  }
}

const queues = (key: string) => QUEUE_CALL.test(functions.get(key)?.body ?? '');

describe('LMS grade passback: every grade-changing write queues it, or says why not', () => {
  it('finds the writes it reads (the scan works)', () => {
    expect(sites.size).toBeGreaterThan(40);
    expect(sites.has(`${S}/assignmentGrade.service.ts#addGrade`)).toBe(true);
  });

  it('classifies every write, and names none that does not exist', () => {
    const unclassified = [...sites.keys()].filter(key => !(key in SITES)).sort();
    expect(unclassified, 'classify these writes in SITES').toEqual([]);
    const unknown = Object.keys(SITES).filter(key => !sites.has(key));
    expect(unknown, 'these SITES entries name no write').toEqual([]);
  });

  it('knows every function that changes a grade inside a transaction', () => {
    const helper = 'packages/services/src/helper/index.ts';
    // Each with the function that queues once that transaction has committed.
    const known: Record<string, string> = {
      [`${helper}#addGradeInTransaction`]: `${helper}#addGradeToGitRepoAssignment`,
      [`${helper}#removeGradeFromGitRepoAssignment`]: `${helper}#removeGradeFromGitRepoAssignment`,
      [`${helper}#applyRegradeResolutionGrades`]: `${S}/regradeRequest.service.ts#resolveRepo`,
    };
    const writers = [...functions.values()]
      .filter(fn => /\bassignmentGrade\.addGrade\(|\bremoveGradeRowInScope\(/.test(fn.body))
      .map(fn => fn.key)
      .filter(key => key !== `${helper}#removeGradeRowInScope`);
    expect(writers.sort()).toEqual(Object.keys(known).sort());
    for (const queuer of Object.values(known)) {
      expect(queues(queuer), `${queuer} must call a queue function`).toBe(true);
    }
  });

  for (const [key, entry] of Object.entries(SITES)) {
    if (entry === 'queues') {
      it(`${key} queues the sync`, () => {
        expect(queues(key), `${key} must call a queue function`).toBe(true);
      });
    } else if ('callers' in entry) {
      it(`${key}: its callers queue the sync`, () => {
        for (const caller of entry.callers) {
          expect(functions.has(caller), `${caller} exists`).toBe(true);
          expect(queues(caller), `${caller} must call a queue function`).toBe(true);
        }
      });
    } else {
      it(`${key} is exempt for a reason`, () => {
        expect(entry.exempt.length).toBeGreaterThan(10);
      });
    }
  }
});
