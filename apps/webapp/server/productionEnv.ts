/**
 * Unset NODE_ENV means production, as under react-router-serve.
 *
 * Imported first by server.ts, before any library: React picks its
 * development or production build from NODE_ENV when it is first loaded (by
 * @react-router/express, before the server build), and React Router's mode
 * follows it too. Setting it any later leaves React's development build
 * beside react-dom's production one, and every error page then fails.
 */
process.env.NODE_ENV = process.env.NODE_ENV ?? 'production';

export const nodeEnv = process.env.NODE_ENV;
