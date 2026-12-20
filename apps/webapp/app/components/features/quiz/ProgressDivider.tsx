import { Typography } from 'antd';
import Emoji from '~/components/ui/display/Emoji';

const { Text } = Typography;

/**
 * ProgressDivider - Shows emoji feedback between quiz questions
 *
 * Displayed after each [QUESTION_COMPLETE] marker to give students
 * visual feedback on their performance before the next question.
 *
 * Format:
 * completed question 4: 🚀
 * Perfect understanding of controlled components!
 */
interface ProgressDividerProps {
  emoji: string;
  briefFeedback?: string;
  questionNum: number;
}

function ProgressDivider({ emoji, briefFeedback, questionNum }: ProgressDividerProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Text className="text-ink-1">
        completed question {questionNum}: <Emoji emoji={emoji} fontSize={16} />
      </Text>
      {briefFeedback && <Text className="text-ink-3">{briefFeedback}</Text>}
    </div>
  );
}

export default ProgressDivider;
