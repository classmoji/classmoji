import type { ReactNode } from 'react';
import { ConfigProvider, Drawer, Space, theme } from 'antd';
import { RobotOutlined } from '@ant-design/icons';
import { useDarkMode } from '~/hooks';

interface QuizFormDrawerShellProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
}

/**
 * The chrome both quiz-form mountings share — the route-driven drawer
 * (`route.tsx`, opened by navigating to `/quizzes/form`, kept for a direct or
 * bookmarked link) and the in-place overlay (`QuizFormDrawer`, mounted at
 * each "New quiz"/"Edit quiz" entry point). Half-width, the same size as the
 * repository and assignment drawers.
 */
const QuizFormDrawerShell = ({ open, onClose, title, children }: QuizFormDrawerShellProps) => {
  const { isDarkMode } = useDarkMode();

  return (
    <ConfigProvider
      theme={{
        algorithm: isDarkMode ? theme.darkAlgorithm : theme.defaultAlgorithm,
      }}
    >
      <Drawer
        title={
          <Space>
            <RobotOutlined />
            {title}
          </Space>
        }
        open={open}
        onClose={onClose}
        placement="right"
        size="min(100vw, 720px)"
        destroyOnHidden
      >
        {children}
      </Drawer>
    </ConfigProvider>
  );
};

export default QuizFormDrawerShell;
