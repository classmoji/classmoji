// trigger deploy
import { customAlphabet } from 'nanoid';

export const generateId = (): number => {
  const nanoid = customAlphabet('0123456789', 9);
  return parseInt(nanoid(), 10);
};

export const titleToIdentifier = (title: string): string => {
  if (!title) return '';
  return title
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, '')
    .replace(/ +/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
};

export * from './classroomEntry.ts';
export * from './csv.ts';
export * from './grades.ts';
export * from './graders.ts';
export * from './emojis.ts';
export * from './quiz.ts';
export * from './importQuizzes.ts';
export * from './importProjectTemplate.ts';
export * from './importTemplates.ts';
export * from './content.ts';
export * from './docs.ts';
export * from './repoNames.ts';
export * from './gitAccount.ts';
export * from './slugOrId.ts';
export * from './subdomains.ts';
export * from './debounce.ts';
export * from './processSafety.ts';
export * from './runtime.ts';
export * from './roomStateStore.ts';
export * from './blockAssetRefs.ts';
export * from './naturalSort.ts';
export * from './surveyQuestions.ts';
export * from './timeZone.ts';
export * from './gitWeb.ts';
export * from './gitlabInstance.ts';
export * from './repoLimits.ts';
export * from './gitIdentity.ts';
export * from './studentsWithoutGit.ts';
export * from './accountSetup.ts';
export * from './hiddenRows.ts';
export * from './assignmentVisibility.ts';
export * from './repoAssignmentHref.ts';
export * from './quizAssignment.ts';
export * from './submissionFeedback.ts';
export * from './handIn.ts';
export * from './fileStorage.ts';
export * from './quizScore.ts';
export * from './quizGrade.ts';
export * from './quizResults.ts';
export * from './extensionPrice.ts';
export * from './lateness.ts';
export * from './tokenDescription.ts';
export * from './avatar.ts';
export * from './categoricalColor.ts';
export * from './proPrice.ts';
export * from './lexicon.ts';
export * from './regrade.ts';
export * from './staffRoles.ts';
