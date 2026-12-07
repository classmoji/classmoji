import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Deletes every `.map` file under a client build directory and returns how
 * many it removed.
 *
 * A production build writes hidden source maps for the whole build. The
 * server's are wanted (wrangler uploads them with the Worker for its stack
 * traces, and they are never served). The client's are static files: left in
 * `build/client` they are published with the other assets, by Workers Assets
 * and by the Fly image alike, so they are removed once the build is done.
 */
export function removeClientSourceMaps(clientDirectory) {
  let entries;
  try {
    entries = readdirSync(clientDirectory, { recursive: true, withFileTypes: true });
  } catch (error) {
    // No client directory, no maps to remove.
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.map')) continue;
    rmSync(join(entry.parentPath, entry.name));
    removed += 1;
  }
  return removed;
}
