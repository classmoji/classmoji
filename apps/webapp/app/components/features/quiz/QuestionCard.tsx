import type { ReactNode } from 'react';
import { Card, Typography } from 'antd';
import { QuestionCircleOutlined } from '@ant-design/icons';
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';

const { Text, Title } = Typography;

/**
 * QuestionCard - Renders a structured quiz question with consistent styling
 *
 * This component is used when the LLM calls the present_question tool,
 * ensuring every question has the same clear, recognizable format.
 */
interface QuestionData {
  question_number: number;
  total_questions: number;
  question_text: string;
  code_snippet?: string;
  code_language?: string;
  context?: string;
  /** Set when the server quoted the code from the student's file (chat quizzes). */
  source?: { path: string; lines: string; changed: boolean };
}

interface QuestionCardProps {
  questionData: QuestionData;
  /** Rendered under the question text: a sandbox question's code sandbox (QuizChat). */
  children?: ReactNode;
}

type MarkdownCodeProps = React.ComponentProps<'code'> & {
  inline?: boolean;
};

/** "5-10" → "lines 5–10", "7" → "line 7", "1-2, 11-15" → "lines 1–2, 11–15". */
const formatQuotedLines = (lines: string): string => {
  const shown = lines.replace(/-/g, '–');
  return /^\d+$/.test(lines.trim()) ? `line ${shown}` : `lines ${shown}`;
};

/** The file and lines a quoted card's code comes from. */
const CodeSource = ({ source }: { source: NonNullable<QuestionData['source']> }) => (
  <div
    data-testid="quiz-code-source"
    style={{
      display: 'flex',
      alignItems: 'center',
      gap: '6px',
      minWidth: 0,
      marginBottom: '4px',
      fontSize: '12px',
      lineHeight: '18px',
      color: 'var(--ink-2)',
    }}
  >
    <span
      title={source.path}
      style={{
        fontFamily: 'monospace',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        minWidth: 0,
      }}
    >
      {source.path}
    </span>
    <span aria-hidden="true">·</span>
    <span style={{ whiteSpace: 'nowrap' }}>{formatQuotedLines(source.lines)}</span>
  </div>
);

const QuestionCard = ({ questionData, children }: QuestionCardProps) => {
  const {
    question_number,
    total_questions,
    question_text,
    code_snippet,
    code_language,
    context,
    source,
  } = questionData;

  return (
    <Card
      size="small"
      style={{
        backgroundColor: 'var(--indigo-bg)',
        border: '1px solid var(--indigo-bord)',
        borderRadius: '8px',
        marginBottom: '8px',
      }}
      styles={{
        body: { padding: '12px 16px' },
      }}
    >
      {/* Question Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          marginBottom: '12px',
          paddingBottom: '8px',
          borderBottom: '1px solid var(--indigo-bord)',
        }}
      >
        <QuestionCircleOutlined
          style={{
            fontSize: '20px',
            color: 'var(--indigo-ink)',
          }}
        />
        <Title
          level={5}
          style={{
            margin: 0,
            color: 'var(--indigo-ink)',
            fontWeight: 600,
          }}
        >
          Question {question_number} of {total_questions}
        </Title>
      </div>

      {/* Context (optional) */}
      {context && (
        <Text
          type="secondary"
          style={{
            display: 'block',
            marginBottom: '8px',
            fontSize: '13px',
            color: 'var(--ink-2)',
            fontStyle: 'italic',
          }}
        >
          {context}
        </Text>
      )}

      {/* Code Snippet (optional) - rendered via ReactMarkdown for syntax highlighting */}
      {code_snippet && (
        <div style={{ marginBottom: '12px' }}>
          {source ? <CodeSource source={source} /> : null}
          <ReactMarkdown
            rehypePlugins={[rehypeHighlight]}
            components={{
              pre: ({ children, ...props }) => (
                <pre
                  style={{
                    backgroundColor: 'var(--code-quote-bg)',
                    color: 'var(--code-quote-ink)',
                    padding: '12px',
                    borderRadius: '6px',
                    overflow: 'auto',
                    margin: 0,
                    fontFamily: 'monospace',
                    fontSize: '14px',
                    border: '1px solid var(--code-quote-border)',
                  }}
                  {...props}
                >
                  {children}
                </pre>
              ),
              code: ({ children, className, ...props }) => (
                <code className={className} {...props}>
                  {children}
                </code>
              ),
            }}
          >
            {`\`\`\`${code_language || ''}\n${code_snippet}\n\`\`\``}
          </ReactMarkdown>
        </div>
      )}

      {/* Question Text */}
      <div
        style={{
          fontSize: '15px',
          lineHeight: '1.6',
          color: 'var(--question-body-ink)',
        }}
      >
        <ReactMarkdown
          rehypePlugins={[rehypeHighlight]}
          components={{
            p: ({ children }) => <p style={{ margin: 0, lineHeight: '1.6' }}>{children}</p>,
            code: ({ inline, children, ...props }: MarkdownCodeProps) =>
              inline ? (
                <code
                  style={{
                    backgroundColor: 'var(--code-quote-inline-bg)',
                    color: 'var(--code-quote-ink)',
                    padding: '2px 4px',
                    borderRadius: '3px',
                    fontFamily: 'monospace',
                    fontSize: '0.9em',
                  }}
                  {...props}
                >
                  {children}
                </code>
              ) : (
                <code {...props}>{children}</code>
              ),
            strong: ({ children }) => <strong style={{ fontWeight: 600 }}>{children}</strong>,
          }}
        >
          {question_text}
        </ReactMarkdown>
      </div>

      {children}
    </Card>
  );
};

export default QuestionCard;
