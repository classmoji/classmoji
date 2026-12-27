import useStore from '~/store';
import { studentsWithoutGit, QUIZ_AUTHOR_SETTING_KEYS } from '@classmoji/utils';
import { useEffect, useMemo, useState } from 'react';
import { useFetcher, useLocation, useNavigate, useParams } from 'react-router';
import { useCallout } from '@classmoji/ui-components';
import { Alert, Button, Form, Input, Select, Space, Switch } from 'antd';
import type { Dayjs } from 'dayjs';
import {
  normalizeExcludedPaths,
  parseExcludedPathsText,
} from '@classmoji/utils/quiz-excluded-paths';
import { MAX_STUDENT_TURNS } from '@classmoji/utils/quiz-agent/limits';
import { QUIZ_MESSAGE_LIMIT_COPY } from '@classmoji/utils/quiz-agent/copy';
import {
  DEFAULT_MAX_ANSWERS,
  HINT_COST,
  HINT_COST_MAX,
  HINT_COST_MIN,
  MAX_ANSWERS_MAX,
  MAX_ANSWERS_MIN,
  checkHintCost,
  checkMaxAnswers,
} from '@classmoji/utils/quiz-agent';
import {
  fromPickerValue,
  pickerLabel,
  toPickerValue,
  type PickerDoc,
} from './sourceMaterialPicker';
import {
  EditableAssignmentPanel,
  ReadOnlyAssignmentPanel,
  changedPanelPayload,
  closesDateError,
  panelDatesChanged,
  panelFormValues,
  panelPayload,
  type AssignmentPanelData,
  type ModuleOption,
} from './QuizAssignmentPanel';

const { TextArea } = Input;
const { Option } = Select;

const EXCLUDED_PATHS_PLACEHOLDER = 'tests/**\n**/*.spec.js\nplaywright.config.*';

/** The "Paths to exclude" textarea's rule: the same check the quiz service makes. */
const validateExcludedPaths = (_rule: unknown, value: string | undefined) => {
  const result = normalizeExcludedPaths(parseExcludedPathsText(value));
  return result.ok ? Promise.resolve() : Promise.reject(new Error(result.error));
};

/**
 * Hint cost and answers per question: the quiz service's own checks, so the
 * message a field shows is the one the server would answer with.
 */
const validateWith =
  (check: (value: unknown) => { ok: true; value: number } | { ok: false; error: string }) =>
  (_rule: unknown, value: unknown) => {
    const result = check(value);
    return result.ok ? Promise.resolve() : Promise.reject(new Error(result.error));
  };
const validateHintCost = validateWith(checkHintCost);
const validateMaxAnswers = validateWith(checkMaxAnswers);

/**
 * A number input's text as the number it says, so the JSON save posts a
 * number. Anything else (an empty field above all, which would otherwise read
 * as 0, a free hint) is kept as typed for the validator to refuse.
 */
const toNumberIfNumeric = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
    ? Number(value)
    : value;

interface QuizFormQuiz {
  id: string;
  name: string;
  repositoryId: string | null;
  systemPrompt: string | null;
  rubricPrompt: string | null;
  subject: string;
  difficultyLevel: string;
  questionCount: number;
  maxAttempts: number;
  gradingStrategy: string;
  hintCost: number;
  maxAnswers: number;
  includeCodeContext: boolean;
  sourceMaterial: string[];
  courseSearchEnabled: boolean;
  codeSandboxEnabled: boolean;
  excludedPaths: string;
}

export interface QuizFormProps {
  /** Called on Cancel, and after a successful save or delete. */
  close: () => void;
  org: string;
  quiz: QuizFormQuiz | null;
  isEditing: boolean;
  assignments: Array<{ id: string; title: string }>;
  examplePrompts: Array<{
    name: string;
    category: string;
    systemPrompt: string;
    rubricPrompt: string;
  }>;
  sourceMaterialOptions: {
    pages: PickerDoc[];
    decks: PickerDoc[];
  };
  canAuthor: boolean;
  isOwner: boolean;
  modules: ModuleOption[];
  assignmentPanel: AssignmentPanelData;
  classroomTokensPerHour: number;
}

/**
 * The quiz form's content: the quiz's own settings, then its Assignment
 * section (where it sits in the course and when students see it) stacked
 * beneath, under a section divider — the same half-drawer shape as
 * `AssignmentFormModal` and `RepositoryFormDrawer`. Mounted by two
 * callers that each own their own Drawer chrome (`QuizFormDrawerShell`):
 * the route-driven drawer (a direct or bookmarked link to `/quizzes/form`)
 * and the in-place overlay (`QuizFormDrawer`) every "New quiz"/"Edit quiz"
 * entry point mounts.
 */
const QuizForm = ({
  close,
  org,
  quiz,
  isEditing,
  assignments,
  examplePrompts,
  sourceMaterialOptions,
  canAuthor,
  isOwner,
  modules,
  assignmentPanel,
  classroomTokensPerHour,
}: QuizFormProps) => {
  const callout = useCallout();
  // No student repositories: no code of theirs for a quiz to read.
  const noRepos = useStore(state => studentsWithoutGit(state.classroom));
  const navigate = useNavigate();
  const { class: classSlug } = useParams();
  const fetcher = useFetcher();
  // Served under every prefix this role can reach (/admin, /teacher and
  // /assistant). The submit target matters as much as the links: posting to
  // the other prefix's list route would miss this drawer's parent action.
  const rolePrefix = useLocation().pathname.split('/')[1];

  const [form] = Form.useForm();
  // I3: the owner or a teacher cannot save a quiz without a module. An
  // assistant's save carries content only, so it needs none.
  const chosenModuleId = Form.useWatch(['assignment', 'moduleId'], form) as string | undefined;
  // Closes may not come before Opens (before Due is fine: a quiz can close
  // early). Checked once a date is changed here, so dates saved before the
  // rule existed do not block a content edit.
  const watchedDates = {
    releaseAt: Form.useWatch(['assignment', 'releaseAt'], form) as Dayjs | null | undefined,
    dueDate: Form.useWatch(['assignment', 'dueDate'], form) as Dayjs | null | undefined,
    closesAt: Form.useWatch(['assignment', 'closesAt'], form) as Dayjs | null | undefined,
  };
  const closesError =
    canAuthor && panelDatesChanged(watchedDates, assignmentPanel)
      ? closesDateError(watchedDates)
      : null;
  const saveBlocked = canAuthor && (!chosenModuleId || closesError !== null);
  const [selectedExample, setSelectedExample] = useState('');

  // Set form values when quiz data is loaded (edit mode)
  useEffect(() => {
    if (quiz) {
      form.setFieldsValue({
        ...quiz,
        ...(canAuthor ? { assignment: panelFormValues(assignmentPanel) } : {}),
      });
    }
  }, [quiz, form, canAuthor, assignmentPanel]);

  // Two option groups for the one ordered source-material list.
  const sourceMaterialSelectOptions = useMemo(
    () => [
      {
        label: 'Pages',
        options: sourceMaterialOptions.pages.map((doc: PickerDoc) => ({
          label: pickerLabel(doc),
          value: toPickerValue('page', doc.id),
        })),
      },
      {
        label: 'Slide decks',
        options: sourceMaterialOptions.decks.map((doc: PickerDoc) => ({
          label: pickerLabel(doc),
          value: toPickerValue('slide', doc.id),
        })),
      },
    ],
    [sourceMaterialOptions]
  );

  // A save that published a quiz students cannot start yet (all of its source
  // material is still draft) comes back with a warning alongside the success.
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data?.warning) {
      callout.show({ variant: 'info', title: fetcher.data.warning });
    }
    // `callout` is stable per CalloutProvider.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.state, fetcher.data]);

  // A refused save answers `{ error }` (source material not in this class,
  // another save of the same material at once, a quiz that is gone) and leaves
  // the drawer open, since only a success closes it: say why, here.
  const saveError =
    fetcher.state === 'idle' && typeof fetcher.data?.error === 'string'
      ? (fetcher.data.error as string)
      : null;

  // Handle successful form submission
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data?.success) {
      // If a new quiz was created, navigate to its detail page
      if (fetcher.data.quizId) {
        navigate(`/${rolePrefix}/${classSlug}/quizzes/${fetcher.data.quizId}`);
      } else {
        // For updates, just close the drawer
        close();
      }
    }
  }, [fetcher.state, fetcher.data, navigate, classSlug, close, rolePrefix]);

  const handleExampleSelect = (exampleName: string) => {
    const example = examplePrompts.find(
      (e: { name: string; systemPrompt: string; rubricPrompt: string }) => e.name === exampleName
    );
    if (example) {
      form.setFieldsValue({
        systemPrompt: example.systemPrompt,
        rubricPrompt: example.rubricPrompt,
      });
    }
    setSelectedExample(exampleName);
  };

  const handleSubmit = () => {
    if (saveBlocked) return;
    form.validateFields().then(
      allValues => {
        // Absent while the quiz is not code-aware (the field is not shown): the
        // saved list is left as it is. So is codeSandboxEnabled, carried in
        // `values` only while its switch is shown.
        const { excludedPaths: excludedPathsText, assignment, ...values } = allValues;
        // An assistant sees the number of questions, max attempts, grading
        // strategy, hint cost and answers per question read-only, and its save
        // never carries them.
        if (!canAuthor) {
          for (const key of QUIZ_AUTHOR_SETTING_KEYS) delete values[key];
        }
        // Posted as numbers (the fields normalize what is typed; a value set
        // before an edit may still be the loader's number or its text).
        for (const key of ['hintCost', 'maxAnswers'] as const) {
          if (values[key] !== undefined) values[key] = toNumberIfNumeric(values[key]);
        }
        // The Assignment panel, for the owner and teachers only: an
        // assistant's save never carries an assignment field. A new quiz
        // sends it whole; an edit sends only what changed here, so a form
        // opened before someone else's change cannot undo it.
        const panel = isEditing
          ? changedPanelPayload(assignment, assignmentPanel)
          : panelPayload(assignment);
        const formData = {
          ...values,
          ...(typeof excludedPathsText === 'string'
            ? { excludedPaths: parseExcludedPathsText(excludedPathsText) }
            : {}),
          ...(canAuthor && Object.keys(panel).length > 0 ? { assignment: panel } : {}),
          // Selection order is material order: one list across pages and decks.
          sourceMaterial: ((values.sourceMaterial ?? []) as string[]).map(fromPickerValue),
          courseSearchEnabled: values.courseSearchEnabled === true,
          _action: isEditing ? 'updateQuiz' : 'createQuiz',
          id: quiz?.id,
        };

        // Submit to parent route's action
        fetcher.submit(formData, {
          method: 'POST',
          action: `/${rolePrefix}/${classSlug}/quizzes`,
          encType: 'application/json',
        });
      },
      () => {
        // A field that fails its rule shows its own message; nothing is sent.
      }
    );
  };

  return (
    <div className="space-y-6">
      {saveError && <Alert type="error" showIcon title={saveError} className="mb-4" />}
      <Form
        form={form}
        layout="vertical"
        initialValues={{
          ...(quiz ?? {
            questionCount: 5,
            maxAttempts: 1,
            gradingStrategy: 'HIGHEST',
            hintCost: HINT_COST,
            maxAnswers: DEFAULT_MAX_ANSWERS,
            subject: '',
            difficultyLevel: 'Beginner',
            includeCodeContext: false,
            excludedPaths: '',
            sourceMaterial: [],
            courseSearchEnabled: false,
            codeSandboxEnabled: false,
          }),
          ...(canAuthor ? { assignment: panelFormValues(assignmentPanel) } : {}),
        }}
      >
        <Form.Item
          name="name"
          label="Quiz Name"
          rules={[{ required: true, message: 'Please enter a quiz name' }]}
        >
          <Input placeholder="e.g., Week 1: JavaScript Basics Review" />
        </Form.Item>

        <Form.Item
          name="repositoryId"
          label="Quiz each student on their code from"
          tooltip="With Code-Aware on, each student is quizzed on their own copy of this repository"
          hidden={noRepos}
        >
          <Select placeholder="No repository" allowClear>
            {assignments?.map((repository: { id: string; title: string }) => (
              <Option key={repository.id} value={repository.id}>
                {repository.title}
              </Option>
            ))}
          </Select>
        </Form.Item>

        <Form.Item
          name="sourceMaterial"
          label="Source material"
          extra="Questions are generated from these documents, in this order. Drafts are used once published."
        >
          <Select
            mode="multiple"
            showSearch={{ optionFilterProp: 'label' }}
            allowClear
            placeholder="Pick the pages and slide decks this quiz is about"
            options={sourceMaterialSelectOptions}
          />
        </Form.Item>

        <Form.Item
          name="courseSearchEnabled"
          label="Allow whole-course search"
          valuePropName="checked"
          extra="Lets the quiz look beyond the linked material to check whether the course covers something a student mentions."
        >
          <Switch checkedChildren="On" unCheckedChildren="Off" />
        </Form.Item>

        {/* Code sandbox questions. A content setting: an assistant may change it. */}
        <Form.Item
          name="codeSandboxEnabled"
          label="Code sandbox questions"
          valuePropName="checked"
          extra="Lets the quiz ask questions the student answers in an editable code sandbox (HTML/CSS/JS, TypeScript or React)."
        >
          <Switch checkedChildren="On" unCheckedChildren="Off" />
        </Form.Item>

        <Form.Item
          name="includeCodeContext"
          label="Code-Aware Quiz"
          valuePropName="checked"
          hidden={noRepos}
          tooltip="Enable AI agent to analyze student's code submission and ask specific questions about their implementation. Requires a linked repository with student repositories."
        >
          <Switch checkedChildren="Enabled" unCheckedChildren="Disabled" />
        </Form.Item>

        {/* Only for a code-aware quiz. Read from the form's store, so it
        is right on the first render of an edit, not only after it. */}
        <Form.Item
          noStyle
          shouldUpdate={(prev, next) => prev.includeCodeContext !== next.includeCodeContext}
        >
          {({ getFieldValue }) =>
            getFieldValue('includeCodeContext') === true ? (
              <Form.Item
                name="excludedPaths"
                label="Paths to exclude"
                extra="One pattern per line, like .gitignore. The quiz never reads or quotes files that match."
                rules={[{ validator: validateExcludedPaths }]}
              >
                <TextArea
                  autoSize={{ minRows: 3, maxRows: 10 }}
                  spellCheck={false}
                  placeholder={EXCLUDED_PATHS_PLACEHOLDER}
                />
              </Form.Item>
            ) : null
          }
        </Form.Item>

        {/* The number of questions, max attempts and grading strategy
        are the owner's and teachers' to set: read-only for a
        teaching assistant, and left out of its save. */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
          <Form.Item
            name="questionCount"
            label="Number of Questions"
            rules={[{ required: true, message: 'Please enter the number of questions' }]}
            tooltip="The number of questions the AI will ask before triggering assessment"
          >
            <Input
              type="number"
              placeholder="Enter number of questions (e.g., 5)"
              min={1}
              max={20}
              disabled={!canAuthor}
              data-testid="quiz-question-count"
            />
          </Form.Item>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
          {/* With the per-attempt message limit under it. */}
          <Form.Item
            name="maxAttempts"
            label="Max Attempts"
            rules={[{ required: true, message: 'Please enter maximum attempts' }]}
            tooltip="Maximum number of attempts allowed. Set to 0 for unlimited attempts."
            extra={
              <span data-testid="quiz-form-message-limit">
                {QUIZ_MESSAGE_LIMIT_COPY.form(MAX_STUDENT_TURNS)}
              </span>
            }
          >
            <Input
              type="number"
              placeholder="Enter max attempts (0 = unlimited)"
              min={0}
              max={10}
              disabled={!canAuthor}
              data-testid="quiz-max-attempts"
            />
          </Form.Item>

          <Form.Item
            name="gradingStrategy"
            label="Grading Strategy"
            rules={[{ required: true, message: 'Please select a grading strategy' }]}
            tooltip="How to calculate the final grade when students have multiple attempts"
          >
            <Select
              placeholder="Select grading strategy"
              disabled={!canAuthor}
              data-testid="quiz-grading-strategy"
            >
              <Option value="HIGHEST">Highest Score</Option>
              <Option value="MOST_RECENT">Most Recent</Option>
              <Option value="FIRST">First Attempt Only</Option>
            </Select>
          </Form.Item>
        </div>

        {/* How answers are taken: author settings too, read-only
        for a teaching assistant and left out of its save (so not
        checked for one either). */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
          <Form.Item
            name="hintCost"
            label="Hint cost"
            normalize={toNumberIfNumeric}
            rules={canAuthor ? [{ validator: validateHintCost }] : []}
            extra="Points off each answer a student gives after a hint on that question. 0 makes hints free."
          >
            <Input
              type="number"
              min={HINT_COST_MIN}
              max={HINT_COST_MAX}
              disabled={!canAuthor}
              data-testid="quiz-hint-cost"
            />
          </Form.Item>

          <Form.Item
            name="maxAnswers"
            label="Answers per question"
            normalize={toNumberIfNumeric}
            rules={canAuthor ? [{ validator: validateMaxAnswers }] : []}
            extra="After the last one the quiz explains the answer and moves on."
          >
            <Input
              type="number"
              min={MAX_ANSWERS_MIN}
              max={MAX_ANSWERS_MAX}
              disabled={!canAuthor}
              data-testid="quiz-max-answers"
            />
          </Form.Item>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
          <Form.Item
            name="subject"
            label="Subject"
            rules={[{ required: true, message: 'Please enter the quiz subject' }]}
            tooltip="The subject area for this quiz (e.g., JavaScript, React, Python)"
          >
            <Input placeholder="e.g., JavaScript Fundamentals" />
          </Form.Item>

          <Form.Item
            name="difficultyLevel"
            label="Difficulty Level"
            rules={[{ required: true, message: 'Please select the difficulty level' }]}
            tooltip="The difficulty level for this quiz"
          >
            <Select placeholder="Select difficulty level">
              <Option value="Beginner">Beginner</Option>
              <Option value="Intermediate">Intermediate</Option>
              <Option value="Advanced">Advanced</Option>
            </Select>
          </Form.Item>
        </div>

        <Form.Item label="Example Templates" tooltip="Select an example to pre-populate prompts">
          <Select
            placeholder="Select an example template (optional)"
            value={selectedExample}
            onChange={handleExampleSelect}
            allowClear
            onClear={() => setSelectedExample('')}
          >
            {examplePrompts.map((example: { name: string; category: string }) => (
              <Option key={example.name} value={example.name}>
                {example.name} ({example.category})
              </Option>
            ))}
          </Select>
        </Form.Item>

        <Form.Item
          name="rubricPrompt"
          label="Grading rubric"
          rules={[{ required: true, message: 'Please enter a grading rubric' }]}
          extra="How answers are graded. Put what the quiz covers in Source material."
        >
          <TextArea
            autoSize={{ minRows: 8, maxRows: 20 }}
            placeholder={`How to grade each answer, for example:

Full credit: explains the idea correctly, in their own words, with an example where one fits.
Partial credit: the right idea, but incomplete or with a small mistake.
No credit: incorrect, or restates the question without explaining it.

Weigh understanding over wording; don't penalize minor syntax slips.`}
          />
        </Form.Item>

        <Form.Item
          name="systemPrompt"
          label="System Prompt (Optional)"
          tooltip="Override defaults only if needed: question style preferences, tone adjustments, prerequisites, or special instructions. Leave empty for standard quiz behavior."
        >
          <TextArea
            autoSize={{ minRows: 2, maxRows: 10 }}
            placeholder="Leave empty for defaults, or specify: question style (code-focused, multiple choice, discussion), tone (stricter for exams), prerequisites, special allowances..."
          />
        </Form.Item>

        {canAuthor ? (
          <EditableAssignmentPanel
            modules={modules}
            isOwner={isOwner}
            classSlug={org}
            classroomTokensPerHour={classroomTokensPerHour}
            closesError={closesError}
          />
        ) : (
          <ReadOnlyAssignmentPanel
            data={assignmentPanel}
            classroomTokensPerHour={classroomTokensPerHour}
          />
        )}

        <div className="flex items-center justify-end gap-2 pt-5 mt-5 border-t border-line">
          <Space>
            <Button onClick={close}>Cancel</Button>
            <Button
              type="primary"
              onClick={handleSubmit}
              loading={fetcher.state !== 'idle'}
              disabled={saveBlocked}
              data-testid="quiz-form-save"
            >
              {isEditing ? 'Update' : 'Create'}
            </Button>
          </Space>
        </div>
      </Form>
    </div>
  );
};

export default QuizForm;
