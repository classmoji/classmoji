import { Result } from 'antd';
import { Button } from '@classmoji/ui-components';
import { IconAlertTriangle } from '@tabler/icons-react';
import { ErrorBoundary as ReactErrorBoundary, type FallbackProps } from 'react-error-boundary';
import { captureBoundaryError } from '~/utils/sentry.client';

const getErrorMessage = (error: unknown) => {
  return error instanceof Error ? error.message : 'Unknown error';
};

const getErrorStack = (error: unknown): string | null => {
  return error instanceof Error && typeof error.stack === 'string' ? error.stack : null;
};

function ErrorFallback({ error, resetErrorBoundary }: FallbackProps) {
  const isDevelopment = import.meta.env.MODE === 'development';

  const handleReset = () => {
    resetErrorBoundary();
  };

  const handleReload = () => {
    window.location.reload();
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-neutral-900">
      <Result
        icon={<IconAlertTriangle size={72} className="text-red-500" />}
        status="error"
        title="Something went wrong"
        subTitle={
          isDevelopment
            ? getErrorMessage(error)
            : "We're sorry, but something unexpected happened. Please try refreshing the page or contact support if the problem persists."
        }
        extra={[
          <Button key="retry" variant="primary" onClick={handleReset}>
            Try Again
          </Button>,
          <Button key="reload" onClick={handleReload}>
            Refresh Page
          </Button>,
        ]}
      >
        {isDevelopment && Boolean(error) && (
          <div className="mt-6 text-left">
            <details className="cursor-pointer">
              <summary className="text-sm font-medium text-ink-1">
                Error Details (Development Only)
              </summary>
              <pre className="mt-2 p-4 bg-nav-hover rounded-md text-xs overflow-auto max-h-96">
                <code className="text-red-600 dark:text-red-400">
                  {String(getErrorStack(error) ?? '')}
                </code>
              </pre>
            </details>
          </div>
        )}
      </Result>
    </div>
  );
}

export default function ErrorBoundary({ children }: { children: React.ReactNode }) {
  return (
    <ReactErrorBoundary
      FallbackComponent={ErrorFallback}
      onError={(error, errorInfo) => {
        if (import.meta.env.MODE === 'development') {
          console.error('Error caught by boundary:', error, errorInfo);
        }
        captureBoundaryError(error, errorInfo);
      }}
      onReset={() => {
        // Optional: Clear any error state in your app
        window.location.hash = '';
      }}
    >
      {children}
    </ReactErrorBoundary>
  );
}
