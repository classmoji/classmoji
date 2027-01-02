import { mojishellAvailable, type MojishellRegistry } from '@classmoji/ui-components/mojishell';
import { loadOnce } from './runner.ts';

/**
 * Whose code this device keeps (at this address: pages and slides each have
 * their own storage), so that it can be deleted when they sign out. Mojishell
 * does the deleting; this only remembers which users to name to it.
 */
const KEY = 'classmoji:code-exercise-users';

function usersIn(json: string | null): string[] {
  try {
    const users: unknown = JSON.parse(json ?? '[]');
    return Array.isArray(users) ? users.filter(user => typeof user === 'string') : [];
  } catch {
    return [];
  }
}

function keptUsers(): string[] {
  try {
    return usersIn(localStorage.getItem(KEY));
  } catch {
    return []; // Storage is blocked: no code is kept either.
  }
}

function keep(users: string[]) {
  try {
    if (users.length > 0) localStorage.setItem(KEY, JSON.stringify(users));
    else localStorage.removeItem(KEY);
  } catch {
    // As above.
  }
}

/** `user`'s code may be kept here from now on. */
export function noteSavedCode(user: string) {
  const users = keptUsers();
  if (!users.includes(user)) keep([...users, user]);
}

let eraser: MojishellRegistry | null = null;

/** Deletes these users' code, and stops their open exercises saving it again. */
async function erase(users: string[]) {
  const mojishell = await loadOnce();
  // Any registry reaches every sandbox of the document; this one runs nothing.
  eraser ??= mojishell.createSandboxRegistry({
    runner: () => Promise.reject(new Error('This registry runs nothing.')),
  });
  for (const user of users) eraser.clearUserSaves(user);
}

/**
 * Deletes the code kept here for anyone but `user` (null: for everyone). What
 * could not be deleted is still noted, and tried again the next time.
 */
export async function clearSavedCode(user: string | null): Promise<void> {
  const others = keptUsers().filter(kept => kept !== user);
  if (others.length === 0 || !mojishellAvailable) return;
  await erase(others);
  keep(keptUsers().filter(kept => !others.includes(kept)));
}

/**
 * Follows what other tabs clear: an exercise still open here would write its
 * code back. Returns the way to stop.
 */
export function followClearedCode(): () => void {
  const heard = (event: StorageEvent) => {
    if (event.key !== KEY || !mojishellAvailable) return;
    const left = usersIn(event.newValue);
    const cleared = usersIn(event.oldValue).filter(user => !left.includes(user));
    if (cleared.length === 0) return;
    erase(cleared).catch(error => console.error('Could not clear saved code:', error));
  };
  window.addEventListener('storage', heard);
  return () => window.removeEventListener('storage', heard);
}
