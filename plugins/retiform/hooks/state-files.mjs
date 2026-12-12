import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const STATE_RETENTION_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;

export function pruneStateFiles(directory, now) {
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    try {
      const path = join(directory, name);
      if (now - statSync(path).mtimeMs > STATE_RETENTION_DAYS * DAY) unlinkSync(path);
    } catch {
      // Another session may have removed it.
    }
  }
}
