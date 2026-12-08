import { Fragment } from 'react';
import { Alert, Card, Space, Tag, Tooltip, Typography } from 'antd';
import {
  BulbOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  RocketOutlined,
  TrophyOutlined,
} from '@ant-design/icons';
import {
  QUIZ_MESSAGE_LIMIT_COPY,
  type QuizEvaluationRecordView,
} from '@classmoji/utils/quiz-agent';
import Emoji from '~/components/ui/display/Emoji';
import { formatDuration } from '~/utils/quizUtils';
import { QuizGradeHero, effectiveBand, useQuizResultSlots } from './QuizResultContext';

const { Title, Text } = Typography;

/**
 * The results panel of a chat-runtime attempt, rendered from its stored
 * evaluation record (`evaluation_json`, or the same record carried by the
 * evaluation tool part / `data-evaluation`). Scores and each question's emoji
 * are the stored values; nothing is recomputed here. The grade shows as the
 * classroom's emoji with its band (E3; the drawer supplies it through
 * `QuizResultProvider`), never as a number. A record the server
 * completed from the recorded results (`source: 'server'`) has no feedback
 * text, and the panel simply shows its band, the scores and per-question
 * results. An attempt the server submitted at its message limit
 * (`submittedAtLimit`) says so above them.
 */
export interface ResultsFocusMetrics {
  totalMs: number | null;
  focusedMs: number;
  percentage: number;
}

interface QuizResultsProps {
  /** Staff's full record, or a student's (no grade number, E1). */
  evaluation: QuizEvaluationRecordView;
  focusMetrics?: ResultsFocusMetrics | null;
  /** The server submitted the attempt at its message limit (its journal says so). */
  submittedAtLimit?: boolean;
}

/** The same five bands the legacy evaluation card uses. */
const scoreColor = (percentage: number) => {
  if (percentage >= 90) return '#52c41a';
  if (percentage >= 70) return '#1890ff';
  if (percentage >= 50) return '#faad14';
  if (percentage >= 30) return '#fa8c16';
  return '#f5222d';
};

const gradeIcon = (score: number | undefined) => {
  if ((score ?? 0) >= 3) return <TrophyOutlined style={{ fontSize: 24, color: '#52c41a' }} />;
  if ((score ?? 0) >= 2) return <BulbOutlined style={{ fontSize: 24, color: '#1890ff' }} />;
  return <RocketOutlined style={{ fontSize: 24, color: '#faad14' }} />;
};

type QuestionResultView = QuizEvaluationRecordView['question_results'][number];

/**
 * What the server counted on a question when it recorded it: the answers it
 * took, the messages the student typed, the hints shown. Staff only: only
 * staff's record carries them (a student's record is narrowed by
 * `QuizEvaluationRecordStudentSchema`, which has none), and a result recorded
 * before they were counted has none either. Each shows only when present.
 */
export function QuestionCounts({ result }: { result: QuestionResultView }) {
  const items = [
    ['Answers given', result.answers_given],
    ['Messages', result.messages_sent],
    ['Hints used', result.hints_used],
  ].filter((item): item is [string, number] => typeof item[1] === 'number');
  if (items.length === 0) return null;
  return (
    <div
      className="mt-1 text-xs text-gray-500 dark:text-gray-400"
      data-testid="quiz-result-question-counts"
    >
      {/* Each count stays on one line; the separators between them are where
          the line breaks in a narrow question card. */}
      {items.map(([label, value], i) => (
        <Fragment key={label}>
          {i > 0 ? ' · ' : ''}
          <span className="whitespace-nowrap">
            {label} {value}
          </span>
        </Fragment>
      ))}
    </div>
  );
}

function QuizResults({
  evaluation,
  focusMetrics = null,
  submittedAtLimit = false,
}: QuizResultsProps) {
  const feedback = evaluation.feedback;
  const slots = useQuizResultSlots();
  // The effective grade's band (D9) when the drawer has it; else the band the
  // server stores on every completion, its own included (a record stored
  // before it was added has it in the model's feedback only).
  const { evaluation: band, numeric_score: bandScore } = effectiveBand(slots, {
    evaluation: evaluation.evaluation ?? feedback?.evaluation ?? null,
    numeric_score: evaluation.numeric_score ?? feedback?.numeric_score ?? null,
  });
  const results = [...(evaluation.question_results ?? [])].sort(
    (a, b) => a.question_num - b.question_num
  );

  return (
    <div className="mt-5" data-testid="quiz-results">
      {slots?.beforeResults}
      {submittedAtLimit && (
        <Alert
          data-testid="quiz-results-limit"
          title={QUIZ_MESSAGE_LIMIT_COPY.submittedAtLimit}
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
        />
      )}
      <Alert
        title="Quiz Complete!"
        description="Your responses have been evaluated. Here are your results:"
        type="success"
        showIcon
        style={{ marginBottom: 20 }}
      />

      <Card
        title={
          band ? (
            <Space>
              {gradeIcon(bandScore ?? undefined)}
              <span>Quiz Evaluation: {band}</span>
            </Space>
          ) : (
            <span>Quiz Results</span>
          )
        }
        extra={slots?.headerExtra}
        // antd cuts a card title to one line; this one wraps, so a narrow
        // drawer still shows the whole band. The header row wraps too, so the
        // student's regrade control moves under the title instead of past the
        // card's edge.
        classNames={{ header: '[&>.ant-card-head-wrapper]:flex-wrap' }}
        styles={{
          title: { whiteSpace: 'normal', overflow: 'visible', paddingBlock: 8 },
          extra: { paddingBlock: 8 },
        }}
        style={{ marginBottom: 16 }}
      >
        <QuizGradeHero band={band} />

        {feedback?.feedback_summary && (
          <div className="mb-5">
            <Title level={5}>Summary</Title>
            <Text>{feedback.feedback_summary}</Text>
          </div>
        )}

        {feedback && feedback.feedback_strengths.length > 0 && (
          <div className="mb-5">
            <Title level={5}>
              <CheckCircleOutlined style={{ color: '#52c41a', marginRight: 8 }} />
              Strengths
            </Title>
            <ul className="list-disc pl-5">
              {feedback.feedback_strengths.map((strength, i) => (
                <li key={i}>
                  <Text>{strength}</Text>
                </li>
              ))}
            </ul>
          </div>
        )}

        {feedback && feedback.feedback_improvements.length > 0 && (
          <div className="mb-5">
            <Title level={5}>
              <BulbOutlined style={{ color: '#faad14', marginRight: 8 }} />
              Areas for Improvement
            </Title>
            <ul className="list-disc pl-5">
              {feedback.feedback_improvements.map((improvement, i) => (
                <li key={i}>
                  <Text>{improvement}</Text>
                </li>
              ))}
            </ul>
          </div>
        )}

        {feedback?.feedback_recommendation && (
          <div className="mb-5">
            <Title level={5}>
              <RocketOutlined style={{ color: '#1890ff', marginRight: 8 }} />
              Next Steps
            </Title>
            <Text>{feedback.feedback_recommendation}</Text>
          </div>
        )}

        {feedback?.feedback_effort_note && (
          <Alert
            title="Learning Journey"
            description={feedback.feedback_effort_note}
            type="info"
            showIcon={false}
            style={{ marginTop: 16 }}
          />
        )}

        {focusMetrics && (
          <div className="mt-4 mb-3">
            <Tooltip
              title="We track how much time you spent actively engaged with the quiz (tab visible and focused) versus time spent away. This helps measure your focus and demonstrates you completed the quiz independently without external resources."
              placement="top"
            >
              <Space
                size="small"
                wrap
                className="cursor-help rounded-md border border-stone-100 bg-stone-50 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-800"
              >
                <Text type="secondary" style={{ fontSize: 13, marginRight: 4 }}>
                  <ClockCircleOutlined style={{ marginRight: 4 }} />
                  Time:
                </Text>
                <Tag style={{ fontSize: 12, margin: 0 }}>
                  Total: {formatDuration(focusMetrics.totalMs)}
                </Tag>
                <Tag color="green" style={{ fontSize: 12, margin: 0 }}>
                  Focused: {formatDuration(focusMetrics.focusedMs)}
                </Tag>
                <Tag
                  color={
                    focusMetrics.percentage > 98
                      ? 'green'
                      : focusMetrics.percentage >= 90
                        ? 'orange'
                        : 'red'
                  }
                  style={{ fontSize: 12, margin: 0 }}
                >
                  {focusMetrics.percentage}% Time on Page
                </Tag>
              </Space>
            </Tooltip>
          </div>
        )}

        {results.length > 0 && (
          <div className="mt-5">
            <Title level={5}>Question Performance</Title>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-2">
              {results.map(result => (
                <div
                  key={result.question_num}
                  data-testid="quiz-result-question"
                  // Coloured by the question's credit where the viewer has it
                  // (staff); a student's record carries none (E1).
                  className={`rounded-lg border-2 bg-white p-2 text-center dark:bg-neutral-900${
                    typeof result.credit_earned === 'number'
                      ? ''
                      : ' border-stone-200 dark:border-neutral-700'
                  }`}
                  style={
                    typeof result.credit_earned === 'number'
                      ? { borderColor: scoreColor(result.credit_earned) }
                      : undefined
                  }
                >
                  <div className="font-bold text-gray-900 dark:text-gray-100">
                    Q{result.question_num}
                    {result.revised ? (
                      <span className="ml-1 text-xs font-normal text-gray-500 dark:text-gray-400">
                        (revised)
                      </span>
                    ) : null}
                  </div>
                  <div className="text-xs text-gray-500 dark:text-gray-400">
                    {result.attempts} attempt{result.attempts !== 1 ? 's' : ''}
                  </div>
                  <div className="my-1">
                    <Emoji emoji={result.emoji} fontSize={20} />
                  </div>
                  <QuestionCounts result={result} />
                  {result.brief_feedback && (
                    <div className="text-xs text-gray-600 dark:text-gray-400">
                      {result.brief_feedback}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}

export default QuizResults;
