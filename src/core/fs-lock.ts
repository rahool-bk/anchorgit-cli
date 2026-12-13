import fs from 'node:fs';
import path from 'node:path';

/**
 * Directory lock (mkdir). Returns a release function, or null if the lock is held
 * and not stale. Does not wait.
 */
export function tryAcquireDirLock(
  lockDir: string,
  staleMs: number
): (() => void) | null {
  const lockMeta = path.join(lockDir, 'meta.json');

  const attempt = (): (() => void) | null => {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(lockMeta, JSON.stringify({ pid: process.pid, time: Date.now() }));
      return () => {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {}
      };
    } catch (err: any) {
      if (err.code !== 'EEXIST') {
        throw err;
      }
      try {
        if (fs.existsSync(lockMeta)) {
          const data = JSON.parse(fs.readFileSync(lockMeta, 'utf-8'));
          if (Date.now() - data.time > staleMs) {
            fs.rmSync(lockDir, { recursive: true, force: true });
            return attempt();
          }
        }
      } catch {
        // held
      }
      return null;
    }
  };

  return attempt();
}

export function isDirLockHeld(lockDir: string, staleMs: number): boolean {
  const lockMeta = path.join(lockDir, 'meta.json');
  if (!fs.existsSync(lockDir)) {
    return false;
  }
  try {
    if (fs.existsSync(lockMeta)) {
      const data = JSON.parse(fs.readFileSync(lockMeta, 'utf-8'));
      if (Date.now() - data.time > staleMs) {
        return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}
