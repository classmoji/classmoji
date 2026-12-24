/**
 * Server-only re-exports for database and service layer.
 *
 * The `.server.js` suffix ensures React Router's Vite plugin
 * completely excludes this module from the client bundle.
 * Without this, importing @classmoji/database or @classmoji/services
 * directly in route files causes a PrismaClient SyntaxError in the browser
 * that prevents React hydration.
 */
import getPrisma from '@classmoji/database';

export { GIT_IDENTITY } from '@classmoji/database';

export const prisma = getPrisma();
export { ClassmojiService } from '@classmoji/services';
export { frameCookieMiddleware, getAuthSession } from '@classmoji/auth/server';
