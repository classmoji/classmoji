/**
 * No MCP tool changes a user's address (`User.email`): an address changes
 * only through the account settings (both addresses' codes) or the support
 * confirmation link. This reads every source file under apps/mcp/src and
 * fails on a write to the user table, or a call of the user service's
 * update or of the address-code service (the support link's confirm), the
 * only service functions that set an existing user's address.
 *
 * The services the tools call are read the same way: none calls the user
 * service's update, and outside those two services no update of a user row (`update`, `updateMany`, `upsert`) names
 * `email`. A create may carry one (`staff_add` hands `staff.addStaff` a
 * contact email for a user it creates when no account exists for that login,
 * stored unverified); a create never touches an existing user.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..');
const SERVICES = join(SRC, '../../../packages/services/src');

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sources(path);
    return /\.(ts|tsx|js|mjs)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });

// A Prisma write on the user model, by any client name (`prisma.user`, `tx.user`, `db.user`…).
const USER_WRITE = /\.user\s*\.\s*(update|updateMany|upsert|createMany|create)\s*\(/;
// The user service's update (ClassmojiService.user.update, or its module imported directly).
const USER_SERVICE_UPDATE = /(ClassmojiService\.user|userService)\s*\.\s*update\s*\(/;
const USER_SERVICE_IMPORT = /from\s+['"]@classmoji\/services\/(user|address-code)['"]/;
const ADDRESS_CODE_SERVICE = /ClassmojiService\.addressCode\b/;
/** The two services that set an existing user's address. */
const ADDRESS_WRITERS = ['/user.service.ts', '/addressCode.service.ts'];

describe('apps/mcp writes no user address', () => {
  const files = sources(SRC);

  it('finds the server sources', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('no source writes the user table, calls the user service update or the address-code service', () => {
    const offenders = files.flatMap(file => {
      const text = readFileSync(file, 'utf8');
      return [USER_WRITE, USER_SERVICE_UPDATE, USER_SERVICE_IMPORT, ADDRESS_CODE_SERVICE]
        .filter(pattern => pattern.test(text))
        .map(pattern => `${relative(SRC, file)}: ${pattern}`);
    });
    expect(offenders).toEqual([]);
  });

  it('the patterns catch the writes they name', () => {
    expect(USER_WRITE.test('await prisma.user.update({ where: { id }, data: { email } })')).toBe(
      true
    );
    expect(USER_WRITE.test('tx.user.upsert({')).toBe(true);
    expect(USER_SERVICE_UPDATE.test('await ClassmojiService.user.update(id, { email })')).toBe(
      true
    );
    expect(USER_WRITE.test('ClassmojiService.user.findById(id)')).toBe(false);
  });

  it('no service update of a user row names email, outside the two address writers', () => {
    const serviceFiles = sources(SERVICES);
    expect(serviceFiles.length).toBeGreaterThan(50);
    const UPDATE = /\.user\s*\.\s*(update|updateMany|upsert)\s*\(/g;
    const offenders: string[] = [];
    let updates = 0;
    for (const file of serviceFiles) {
      if (ADDRESS_WRITERS.some(name => file.endsWith(name))) continue;
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(UPDATE)) {
        updates += 1;
        // The call's arguments, to its closing parenthesis.
        let depth = 0;
        let end = match.index + match[0].length - 1;
        for (; end < text.length; end++) {
          if (text[end] === '(') depth += 1;
          else if (text[end] === ')' && --depth === 0) break;
        }
        const call = text.slice(match.index, end + 1);
        if (/\bemail\b/.test(call))
          offenders.push(`${relative(SERVICES, file)}: ${call.slice(0, 80)}`);
      }
    }
    expect(updates).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it('no service calls the user service update, or imports it by name', () => {
    const IMPORTS_UPDATE = /import\s*\{[^}]*\bupdate\b[^}]*\}\s*from\s*['"]\.\/user\.service/;
    const offenders = sources(SERVICES)
      .filter(file => !file.endsWith('/user.service.ts'))
      .filter(file => {
        const text = readFileSync(file, 'utf8');
        return USER_SERVICE_UPDATE.test(text) || IMPORTS_UPDATE.test(text);
      })
      .map(file => relative(SERVICES, file));
    expect(offenders).toEqual([]);
  });
});
