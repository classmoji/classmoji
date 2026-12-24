/**
 * `react-router-serve` logs each request with its whole address
 * (`morgan('tiny')`), and a query can carry a credential: an invitation's link,
 * a sign-in code. This makes that line hold the path alone.
 *
 * It is set on the server's own copy of morgan, whose tokens are read at each
 * line. A function the server entry calls, not a side effect of importing this:
 * the build drops an import nothing is used from. `react-router dev` logs no
 * requests.
 */
import { createRequire } from 'node:module';

interface LoggedRequest {
  originalUrl?: string;
  url?: string;
}

interface Morgan {
  token: (name: string, read: (request: LoggedRequest) => string) => void;
}

export const logPathsOnly = (): void => {
  const require = createRequire(import.meta.url);
  const serve = createRequire(require.resolve('@react-router/serve/package.json'));
  (serve('morgan') as Morgan).token(
    'url',
    ({ originalUrl, url }) => (originalUrl || url || '').split('?')[0]
  );
};
