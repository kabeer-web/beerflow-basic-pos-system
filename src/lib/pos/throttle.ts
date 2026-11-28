/**
 * Slows down password guessing at the till (login and owner-approval prompts).
 * After MAX_FAILURES wrong tries in a row the key is locked for LOCK_MS.
 * Storage is injectable so it is unit-testable; in the app it uses sessionStorage so a
 * page refresh does not reset the counter.
 */
export const MAX_FAILURES = 5;
export const LOCK_MS = 30_000;

export interface ThrottleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface Entry {
  failures: number;
  lockedUntil: number;
}

function read(storage: ThrottleStorage, key: string): Entry {
  try {
    const raw = storage.getItem(`bf-throttle:${key}`);
    if (!raw) return { failures: 0, lockedUntil: 0 };
    const parsed = JSON.parse(raw) as Partial<Entry>;
    return { failures: Number(parsed.failures) || 0, lockedUntil: Number(parsed.lockedUntil) || 0 };
  } catch {
    return { failures: 0, lockedUntil: 0 };
  }
}

function write(storage: ThrottleStorage, key: string, entry: Entry) {
  try {
    storage.setItem(`bf-throttle:${key}`, JSON.stringify(entry));
  } catch {
    /* storage blocked: throttle degrades to no-op rather than blocking the till */
  }
}

/** Seconds still to wait, or 0 when the key is free to try. */
export function secondsLocked(storage: ThrottleStorage, key: string, now = Date.now()): number {
  const entry = read(storage, key);
  return entry.lockedUntil > now ? Math.ceil((entry.lockedUntil - now) / 1000) : 0;
}

export function recordFailure(storage: ThrottleStorage, key: string, now = Date.now()): void {
  const entry = read(storage, key);
  const failures = entry.lockedUntil > 0 && entry.lockedUntil <= now ? 1 : entry.failures + 1;
  if (failures >= MAX_FAILURES) write(storage, key, { failures: 0, lockedUntil: now + LOCK_MS });
  else write(storage, key, { failures, lockedUntil: 0 });
}

export function clearFailures(storage: ThrottleStorage, key: string): void {
  try {
    storage.removeItem(`bf-throttle:${key}`);
  } catch {
    /* ignore */
  }
}
