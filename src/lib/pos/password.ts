/**
 * Password hashing (PBKDF2-HMAC-SHA256 via Web Crypto).
 *
 * Stored formats:
 *   v2 (current): "pbkdf2-sha256$<iterations>$<saltHex>$<hashHex>"
 *   v1 (legacy):  "<saltHex>:<hashHex>"  — always 20,000 iterations
 *
 * OWASP's Password Storage Cheat Sheet asks for 600,000+ iterations with HMAC-SHA-256.
 * Old v1 hashes still verify; `needsRehash()` lets the login flow upgrade them silently
 * the next time that person signs in, so nobody gets locked out by this change.
 */
export const PASSWORD_ITERATIONS = 600_000;
const LEGACY_ITERATIONS = 20_000;
const V2_PREFIX = "pbkdf2-sha256";

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    key,
    256,
  );
  return toHex(new Uint8Array(bits));
}

/**
 * Hash a password. `saltHex` and `iterations` exist for tests / verification; normal callers
 * pass only the password and always get the current v2 format.
 */
export async function hashPassword(
  password: string,
  saltHex?: string,
  iterations: number = PASSWORD_ITERATIONS,
): Promise<string> {
  const salt = saltHex ? fromHex(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, iterations);
  return `${V2_PREFIX}$${iterations}$${toHex(salt)}$${hash}`;
}

function sameText(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

interface Parsed {
  iterations: number;
  saltHex: string;
  hashHex: string;
}

function parse(stored: string): Parsed | null {
  if (stored.startsWith(`${V2_PREFIX}$`)) {
    const [, iterationText, saltHex, hashHex] = stored.split("$");
    const iterations = Number(iterationText);
    if (!Number.isInteger(iterations) || iterations < 1 || !saltHex || !hashHex) return null;
    return { iterations, saltHex, hashHex };
  }
  const [saltHex, hashHex] = stored.split(":");
  if (!saltHex || !hashHex) return null;
  return { iterations: LEGACY_ITERATIONS, saltHex, hashHex };
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parse(stored);
  if (!parsed) return false;
  const next = await derive(password, fromHex(parsed.saltHex), parsed.iterations);
  return sameText(next, parsed.hashHex);
}

/** True when a stored hash is older / weaker than the current standard. */
export function needsRehash(stored: string): boolean {
  const parsed = parse(stored);
  return !parsed || parsed.iterations < PASSWORD_ITERATIONS;
}
