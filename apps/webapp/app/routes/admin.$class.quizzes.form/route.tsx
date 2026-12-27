import { redirect } from 'react-router';
import { useRouteDrawer } from '~/hooks';
import { assertClassroomAccess } from '~/utils/helpers';
import { quizzesVisibleOrThrow } from '~/utils/classroomProFlag.server';
import { ClassmojiService } from '@classmoji/services';
import { canAuthorQuiz } from '@classmoji/utils';
import { DEFAULT_MAX_ANSWERS, HINT_COST } from '@classmoji/utils/quiz-agent';
import { pickerOptions, toPickerValues, type LinkedDoc } from './sourceMaterialPicker';
import type { AssignmentPanelData } from './QuizAssignmentPanel';
import QuizFormDrawerShell from './QuizFormDrawerShell';
import QuizForm from './QuizForm';

import type { Route } from './+types/route';

export async function loader({ params, request, url }: Route.LoaderArgs) {
  const classSlug = params.class!;
  const quizId = url.searchParams.get('quizId');

  // Dynamic import to keep server-side dependencies on the server only
  const { getExamplePrompts } = await import('@classmoji/services');

  const {
    userId: _userId,
    classroom,
    membership,
  } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    resourceType: 'ADMIN_QUIZ_FORM',
    attemptedAction: quizId ? 'edit_quiz' : 'create_quiz',
  });

  if (!(await quizzesVisibleOrThrow(classroom.id))) {
    throw new Response('Not Found', { status: 404 });
  }

  // Creating a quiz is the owner's and teachers' (the quizzes action refuses
  // anyone else): a teaching assistant who opens the form with no quiz goes
  // back to the quiz list it opens over, under the prefix they came by.
  const canAuthor = canAuthorQuiz(membership?.role);
  if (!quizId && !canAuthor) {
    throw redirect(url.pathname.replace(/\/form\/?$/, '') || `/assistant/${classSlug}/quizzes`);
  }

  // Fetch repositories for linking
  const repositories = await ClassmojiService.repository.findByClassroomId(classroom.id);
  // The classroom's price per extension hour: what an empty Tokens per hour means.
  const classroomPrice: unknown = classroom.settings?.default_tokens_per_hour;
  const classroomTokensPerHour = typeof classroomPrice === 'number' ? classroomPrice : 0;
  // The modules a quiz can live in, for the Assignment panel.
  const modules = (await ClassmojiService.module.findByClassroomSlug(classSlug)).map(m => ({
    id: m.id,
    title: m.title,
  }));
  // Opened from a module's "Add → Quiz": that module, if it is this class's.
  const requestedModuleId = url.searchParams.get('moduleId');
  const presetModuleId = modules.some(m => m.id === requestedModuleId) ? requestedModuleId : null;
  const examplePrompts = getExamplePrompts();
  // Pages and reveal.js decks for the source-material picker (id, title, draft).
  const sourceMaterialOptions = await ClassmojiService.quizSourceMaterial.listSourceMaterialOptions(
    classroom.id
  );

  // If editing, fetch the quiz data
  let quiz = null;
  // The documents the quiz links now, which the picker must be able to name.
  let linked: ReadonlyArray<LinkedDoc> = [];
  // The Assignment panel: a new quiz starts unpublished at weight 0 (in the
  // module it was added from, if any).
  let assignmentPanel: AssignmentPanelData = {
    moduleId: presetModuleId,
    moduleTitle: modules.find(m => m.id === presetModuleId)?.title ?? null,
    releaseAt: null,
    dueDate: null,
    closesAt: null,
    weight: 0,
    tokensPerHour: null,
    isPublished: false,
  };
  // A quiz deleted (or moved) between the click and this load leaves `quiz`
  // null with `isEditing` true: the drawer shows "this quiz is gone" instead
  // of a thrown 404, since this loader also answers a fetcher opening the
  // drawer in place, where a thrown Response has no route transition to land
  // on and would surface at the current page's own error boundary instead.
  const found = quizId ? await ClassmojiService.quiz.findById(quizId) : null;
  if (found && found.classroom_id.toString() === classroom.id.toString()) {
    linked = found.source_material;

    // Its assignment's values; a quiz in no module shows what it has today
    // (its own due date, weight and publish state), and a closed one closes
    // at its last update, as the save will record it.
    const assignment = found.assignment;
    assignmentPanel = assignment
      ? {
          moduleId: assignment.module_id,
          moduleTitle: assignment.module?.title ?? null,
          releaseAt: assignment.release_at?.toISOString() ?? null,
          dueDate: assignment.student_deadline?.toISOString() ?? null,
          closesAt: assignment.closes_at?.toISOString() ?? null,
          weight: assignment.weight,
          tokensPerHour: assignment.tokens_per_hour,
          isPublished: assignment.is_published,
        }
      : {
          moduleId: null,
          moduleTitle: null,
          releaseAt: null,
          dueDate: found.due_date?.toISOString() ?? null,
          closesAt: found.status === 'CLOSED' ? found.updated_at.toISOString() : null,
          weight: found.weight,
          tokensPerHour: null,
          isPublished: found.status !== 'DRAFT',
        };

    // Transform for frontend. Due date, weight and publish state are the
    // Assignment panel's (above), not quiz fields.
    quiz = {
      id: found.id,
      name: found.name,
      repositoryId: found.repository_id?.toString() || null,
      systemPrompt: found.system_prompt,
      rubricPrompt: found.rubric_prompt,
      subject: found.subject || '',
      difficultyLevel: found.difficulty_level || 'Beginner',
      questionCount: found.question_count || 5,
      maxAttempts: found.max_attempts ?? 1,
      gradingStrategy: found.grading_strategy || 'HIGHEST',
      hintCost: found.hint_cost ?? HINT_COST,
      maxAnswers: found.max_answers ?? DEFAULT_MAX_ANSWERS,
      includeCodeContext: found.include_code_context || false,
      // In material order, as picker values.
      sourceMaterial: toPickerValues(found.source_material),
      courseSearchEnabled: found.course_search_enabled,
      codeSandboxEnabled: found.code_sandbox_enabled,
      // The textarea's text: one pattern per line.
      excludedPaths: (found.excluded_paths ?? []).join('\n'),
    };
  }

  return {
    org: classSlug,
    quiz,
    isEditing: Boolean(quizId),
    // Decision 4(b): the owner and teachers edit the Assignment panel, the
    // number of questions, max attempts, grading strategy, hint cost and
    // answers per question; they are
    // read-only for a teaching assistant. The quizzes action enforces it.
    canAuthor,
    isOwner: membership?.role === 'OWNER',
    modules,
    assignmentPanel,
    classroomTokensPerHour,
    assignments: repositories, // Keep variable name for backward compat with component
    examplePrompts,
    // What the classroom offers, plus any linked document it does not.
    sourceMaterialOptions: pickerOptions(sourceMaterialOptions, linked),
  };
}

function QuizFormRoute({ loaderData }: Route.ComponentProps) {
  const { isEditing, quiz } = loaderData;
  const { opened, close } = useRouteDrawer({});
  // A quiz deleted (or moved) between the click and this load: the loader
  // answers `isEditing: true` with `quiz: null` rather than throwing, so this
  // shows a plain message instead of a thrown 404 — see the loader's comment.
  const gone = isEditing && !quiz;

  return (
    <QuizFormDrawerShell
      open={opened}
      onClose={close}
      title={isEditing ? 'Edit Quiz' : 'Create New Quiz'}
    >
      {gone ? (
        <p className="text-sm text-ink-3">This quiz is gone — someone may have just deleted it.</p>
      ) : (
        <QuizForm {...loaderData} close={close} />
      )}
    </QuizFormDrawerShell>
  );
}

export default QuizFormRoute;
