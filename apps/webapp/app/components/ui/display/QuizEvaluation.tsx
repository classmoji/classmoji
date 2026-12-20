import { Card, Space, Typography, Tooltip } from 'antd';
import {
  CheckCircleFilled,
  CheckCircleOutlined,
  BulbOutlined,
  RocketOutlined,
  ClockCircleOutlined,
} from '@ant-design/icons';
import { Pill } from '@classmoji/ui-components';
import { formatDuration } from '~/utils/quizUtils';
import Emoji from '~/components/ui/display/Emoji';
import {
  QuizGradeHero,
  effectiveBand,
  useQuizResultSlots,
} from '~/components/features/quiz/QuizResultContext';
import { scoreColor, gradeIcon, QuizBanner } from '~/components/features/quiz/quizChatColors';

const { Title, Text } = Typography;

export interface QuestionResult {
  question_num: number;
  /** Staff views only: a student's results carry no credit (E1). */
  credit_earned?: number;
  attempts: number;
  /** The emoji stored with the result, from the classroom's scale (attemptDrawerView). */
  emoji?: string | null;
}

export interface EvaluationData {
  partial_credit_percentage?: number;
  raw_percentage?: number;
  numeric_score?: number;
  evaluation?: string;
  feedback_summary?: string;
  feedback_strengths?: string[];
  feedback_improvements?: string[];
  feedback_recommendation?: string;
  feedback_effort_note?: string;
  question_results?: QuestionResult[];
  [key: string]: unknown;
}

export interface FocusMetrics {
  totalMs: number | null;
  focusedMs: number;
  percentage: number;
}

interface QuizEvaluationProps {
  evaluationData: EvaluationData | null;
  focusMetrics?: FocusMetrics | null;
}

const QuizEvaluation = ({ evaluationData, focusMetrics }: QuizEvaluationProps) => {
  const slots = useQuizResultSlots();
  if (!evaluationData) return null;

  // The grade shows as the classroom's emoji with its band (E3), never as a
  // number; the band follows the effective grade when the drawer has it (D9).
  const { evaluation: band, numeric_score: bandScore } = effectiveBand(slots, {
    evaluation: evaluationData.evaluation ?? null,
    numeric_score: evaluationData.numeric_score ?? null,
  });

  return (
    <div style={{ marginTop: 20 }}>
      {slots?.beforeResults}
      <QuizBanner
        hue="mint"
        icon={<CheckCircleFilled className="!text-mint-ink" />}
        title="Quiz Complete!"
        description="Your responses have been evaluated. Here are your results:"
        className="mb-5"
      />

      <Card
        title={
          <Space>
            {gradeIcon(bandScore ?? 0)}
            <span>Quiz Evaluation: {band}</span>
          </Space>
        }
        extra={slots?.headerExtra}
        // As the chat runtime's card (QuizResults): the title wraps instead of
        // being cut, and the student's regrade control moves under it.
        classNames={{ header: '[&>.ant-card-head-wrapper]:flex-wrap' }}
        styles={{
          title: { whiteSpace: 'normal', overflow: 'visible', paddingBlock: 8 },
          extra: { paddingBlock: 8 },
        }}
        style={{ marginBottom: 16 }}
      >
        <QuizGradeHero band={band} />

        <div style={{ marginBottom: 20 }}>
          <Title level={5}>Summary</Title>
          <Text>{evaluationData.feedback_summary}</Text>
        </div>

        {evaluationData.feedback_strengths && evaluationData.feedback_strengths.length > 0 && (
          <div style={{ marginBottom: 20 }}>
            <Title level={5}>
              <CheckCircleOutlined className="!text-mint-ink" style={{ marginRight: 8 }} />
              Strengths
            </Title>
            <ul>
              {evaluationData.feedback_strengths.map((strength: string, index: number) => (
                <li key={index}>
                  <Text>{strength}</Text>
                </li>
              ))}
            </ul>
          </div>
        )}

        {evaluationData.feedback_improvements &&
          evaluationData.feedback_improvements.length > 0 && (
            <div style={{ marginBottom: 20 }}>
              <Title level={5}>
                <BulbOutlined className="!text-amber-ink" style={{ marginRight: 8 }} />
                Areas for Improvement
              </Title>
              <ul>
                {evaluationData.feedback_improvements.map((improvement: string, index: number) => (
                  <li key={index}>
                    <Text>{improvement}</Text>
                  </li>
                ))}
              </ul>
            </div>
          )}

        {evaluationData.feedback_recommendation && (
          <div style={{ marginBottom: 20 }}>
            <Title level={5}>
              <RocketOutlined className="!text-indigo-ink" style={{ marginRight: 8 }} />
              Next Steps
            </Title>
            <Text>{evaluationData.feedback_recommendation}</Text>
          </div>
        )}

        {evaluationData.feedback_effort_note && (
          <QuizBanner
            hue="indigo"
            title="Learning Journey"
            description={evaluationData.feedback_effort_note}
            className="mt-4"
          />
        )}

        {focusMetrics && (
          <div style={{ marginTop: 16, marginBottom: 12 }}>
            <Tooltip
              title="We track how much time you spent actively engaged with the quiz (tab visible and focused) versus time spent away. This helps measure your focus and demonstrates you completed the quiz independently without external resources."
              placement="top"
            >
              <Space
                size="small"
                wrap
                className="cursor-help rounded-md border border-line bg-page-over px-3 py-2"
              >
                <Text type="secondary" style={{ fontSize: 13, marginRight: 4 }}>
                  <ClockCircleOutlined style={{ marginRight: 4 }} />
                  Time:
                </Text>
                <Pill hue="neutral">Total: {formatDuration(focusMetrics.totalMs)}</Pill>
                <Pill hue="mint">Focused: {formatDuration(focusMetrics.focusedMs)}</Pill>
                <Pill
                  hue={
                    focusMetrics.percentage > 98
                      ? 'mint'
                      : focusMetrics.percentage >= 90
                        ? 'amber'
                        : 'rose'
                  }
                >
                  {focusMetrics.percentage}% Time on Page
                </Pill>
              </Space>
            </Tooltip>
          </div>
        )}

        {evaluationData.question_results && evaluationData.question_results.length > 0 && (
          <div style={{ marginTop: 20 }}>
            <Title level={5}>Question Performance</Title>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))',
                gap: 8,
              }}
            >
              {evaluationData.question_results.map((result: QuestionResult) => {
                // Coloured by the question's credit where the viewer has it
                // (staff); a student's results carry none (E1).
                const creditPct = result.credit_earned;
                return (
                  <Card
                    key={result.question_num}
                    size="small"
                    style={{
                      textAlign: 'center',
                      ...(typeof creditPct === 'number'
                        ? { borderColor: scoreColor(creditPct) }
                        : {}),
                    }}
                  >
                    <div style={{ fontWeight: 'bold' }}>Q{result.question_num}</div>
                    <div className="text-xs text-ink-3">
                      {result.attempts} attempt{result.attempts !== 1 ? 's' : ''}
                    </div>
                    {/* The emoji stored with the result (the classroom's scale), never recomputed. */}
                    <div style={{ fontSize: 20 }}>
                      {result.emoji ? <Emoji emoji={result.emoji} fontSize={20} /> : null}
                    </div>
                  </Card>
                );
              })}
            </div>
          </div>
        )}
      </Card>
    </div>
  );
};

export default QuizEvaluation;
