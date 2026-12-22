/**
 * Whether Claude Code is refreshing its login, seen from its lock.
 *
 * Anthropic replaces the refresh token when Claude Code uses it. A Claude Code
 * that ends before it has saved the new one leaves the spent token behind, and
 * the user has to log in again. Claude Code holds `.oauth_refresh.lock` in its
 * config directory from before the token request until after the save. Only the
 * lock's modification time is read, never the login.
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Claude Code touches its lock every 5 seconds; after three missed touches nobody holds it. */
const LOCK_LIVE_MS = 15_000;
/** Claude Code gives up a refresh after 30 seconds. */
export const LOGIN_REFRESH_LIMIT_MS = 35_000;
export const LOGIN_REFRESH_POLL_MS = 100;

/** The lock of the login that a child with this environment and directory uses. */
export function loginRefreshLock(env: NodeJS.ProcessEnv, cwd: string): string {
  const home = env[process.platform === "win32" ? "USERPROFILE" : "HOME"] || homedir();
  return resolve(cwd, env["CLAUDE_CONFIG_DIR"] || join(home, ".claude"), ".oauth_refresh.lock");
}

export function isLoginRefreshing(lock: string): boolean {
  try {
    return Date.now() - statSync(lock).mtimeMs <= LOCK_LIVE_MS;
  } catch {
    return false;
  }
}
