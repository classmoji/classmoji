/**
 * The request log of react-router-serve holds the path alone: the line morgan
 * writes for a request whose query carries an invitation's link has no trace
 * of it. Read through the server's own morgan, as react-router-serve uses it.
 */
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { logPathsOnly } from '../requestLog.server';

const require = createRequire(import.meta.url);
const morgan = createRequire(require.resolve('@react-router/serve/package.json'))('morgan');

it('keeps the query out of the line', () => {
  logPathsOnly();
  const line = morgan.compile(':method :url')(
    morgan,
    { method: 'GET', originalUrl: '/select-organization.data?invite=SECRET', url: '/x' },
    {}
  );
  expect(line).toBe('GET /select-organization.data');
  expect(morgan.url({ url: '/?redirect=%2Fselect-organization%3Finvite%3DSECRET' })).toBe('/');
});
