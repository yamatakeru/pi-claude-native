/**
 * Request-scoped child supervision for the official `claude` executable.
 *
 * Each Pi model call owns one child in its own process group, so abort and
 * failure kill the full tree (the npm `claude` shim is `cmd.exe` -> `node`
 * on Windows; plain `kill()` would orphan the node child holding the real
 * request open). Stdout is consumed as newline-delimited JSON with an idle
 * deadline that resets on every received line.
 *
 * A child that is refreshing the login is killed only after the refresh, since
 * killing it earlier can lose the login (login-refresh.ts). The caller learns
 * of a cancellation or failure at once and never waits for that.
 */

import { ChildProcess, spawn, spawnSync } from "node:child_process";
export { stableChildCwd } from "./child-cwd.js";

import {
  cancelledError,
  timeoutError,
} from "./errors.js";
import {
  LOGIN_REFRESH_LIMIT_MS,
  LOGIN_REFRESH_POLL_MS,
  isLoginRefreshing,
  loginRefreshLock,
} from "./login-refresh.js";

const STDERR_CAP = 16 * 1024;

/** Kill a process and every descendant. Idempotent. */
function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    const result = spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
      stdio: "ignore",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`taskkill failed for native process ${pid}: exit ${result.status}, signal ${result.signal}`);
    }
    return;
  }
  try {
    // windows-footgun: guarded, the win32 branch above never reaches this line.
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") throw error;
    // The process group has already exited.
  }
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface ChildHandle {
  writeLine(line: string): Promise<void>;
  closeStdin(): void;
  /**
   * Next stdout line, or null on EOF. Throws on timeout or cancellation. The
   * timeout starts again when it ends during a login refresh.
   */
  nextLine(): Promise<string | null>;
  /** The child's exit, within timeoutMs. Throws at once on failure or cancellation. */
  wait(): Promise<ExitInfo>;
  /** Reject pending reads, writes and waits, and end the tree. */
  cancel(): void;
  /** Resolves when no login refresh is running, after at most its limit. The idle deadline rests meanwhile. */
  loginSettled(): Promise<void>;
  /** True while a cancelled or failed child is left alive to finish a login refresh. */
  readonly finishingLogin: boolean;
  /** Resolves when the child is gone, however it ended. Never rejects. */
  readonly closed: Promise<void>;
  readonly exitInfo: ExitInfo | null;
  stderrTail(maxChars?: number): string;
}

export function spawnSupervised(options: {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** How long a login refresh may put off the end of the child. */
  loginRefreshLimitMs?: number;
}): ChildHandle {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error("timeoutMs must be positive finite milliseconds");
  }
  const proc = spawn(options.command, options.args, {
    env: options.env,
    cwd: options.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    // Own process group on both platforms (CREATE_NEW_PROCESS_GROUP on Windows).
    detached: true,
    windowsHide: true,
  });
  // Keep Pi alive until the request-scoped child closes. One-shot callers
  // must receive final usage and tool calls before the process can exit.

  const queue: string[] = [];
  const waiters: Array<{
    resolve: (line: string | null) => void;
    reject: (error: Error) => void;
  }> = [];
  let stdoutText = "";
  let stdoutClosed = false;
  let exit: ExitInfo | null = null;
  let failed: Error | null = null;
  let cancelled = false;
  let lastActivity = Date.now();
  let stderrBuf = "";
  let finishingLogin = false;
  let ending = false;
  let refreshSeenAt: number | null = null;
  let loginWaits = 0;
  const exitWaiters = new Set<{ resolve: (info: ExitInfo) => void; reject: (error: Error) => void }>();
  const pendingWrites = new Set<(error: Error) => void>();
  const lock = loginRefreshLock(options.env, options.cwd);
  const refreshLimitMs = options.loginRefreshLimitMs ?? LOGIN_REFRESH_LIMIT_MS;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const poke = (): void => {
    lastActivity = Date.now();
  };
  const idleLeft = (): number => options.timeoutMs - (Date.now() - lastActivity);

  /**
   * Restart the idle deadline when it ends during a login refresh, within the
   * refresh's limit. It never ends while `loginSettled` waits, which has the
   * same limit: the lock is only polled, so it can be gone before that notices.
   */
  const extendForLogin = (): boolean => {
    if (loginWaits > 0) {
      poke();
      return true;
    }
    if (!isLoginRefreshing(lock)) return false;
    refreshSeenAt ??= performance.now();
    if (performance.now() - refreshSeenAt >= refreshLimitMs) return false;
    poke();
    return true;
  };

  const settleWaiter = (line: string | null, error: Error | null): boolean => {
    const waiter = waiters.shift();
    if (!waiter) {
      return false;
    }
    if (error) {
      waiter.reject(error);
    } else {
      waiter.resolve(line);
    }
    return true;
  };

  const failAll = (error: Error): void => {
    failed ??= error;
    for (const reject of [...pendingWrites]) reject(failed);
    let waiter = waiters.shift();
    while (waiter) {
      waiter.reject(failed);
      waiter = waiters.shift();
    }
    for (const exitWaiter of [...exitWaiters]) exitWaiter.reject(failed);
  };

  /** Call `then` once no login refresh runs, the limit has passed, or the child is gone. */
  const afterLogin = (then: () => void): void => {
    const deadline = performance.now() + refreshLimitMs;
    const step = (): void => {
      if (!exit && performance.now() < deadline && isLoginRefreshing(lock)) {
        setTimeout(step, LOGIN_REFRESH_POLL_MS);
      } else {
        then();
      }
    };
    step();
  };

  const killTree = (): void => {
    if (proc.pid !== undefined && proc.exitCode === null) {
      killProcessTree(proc.pid);
    }
  };

  /** End the tree once, after a running login refresh. Throws when an immediate kill fails. */
  const endTree = (): void => {
    if (ending) return;
    ending = true;
    if (exit || !isLoginRefreshing(lock)) {
      killTree();
      return;
    }
    finishingLogin = true;
    afterLogin(() => {
      try {
        killTree();
      } catch {
        // The caller already has its error; nobody is left to report this to.
      }
    });
  };

  const terminate = (error: Error): void => {
    let failure = failed ?? error;
    try {
      endTree();
    } catch (killError) {
      failure = new AggregateError([failure, killError], "Native request failed and its process tree could not be terminated");
      failed = failure;
    }
    failAll(failure);
  };
  proc.stdin?.on("error", (error: Error) => terminate(error));
  proc.stdin?.on("close", () => {
    if (pendingWrites.size > 0) terminate(new Error("Native stdin closed before a write completed"));
  });

  proc.stdout?.setEncoding("utf-8");
  proc.stdout?.on("data", (chunk: string) => {
    // Nobody reads after a failure; keep the pipe empty while a refresh ends.
    if (failed) return;
    stdoutText += chunk;
    let index = stdoutText.indexOf("\n");
    while (index !== -1) {
      const line = stdoutText.slice(0, index);
      stdoutText = stdoutText.slice(index + 1);
      poke();
      if (!settleWaiter(line, null)) {
        queue.push(line);
      }
      index = stdoutText.indexOf("\n");
    }
  });
  proc.stdout?.on("close", () => {
    stdoutClosed = true;
    if (stdoutText.length > 0) {
      const line = stdoutText;
      stdoutText = "";
      poke();
      if (!settleWaiter(line, null)) {
        queue.push(line);
      }
    }
    let waiter = waiters.shift();
    while (waiter) {
      waiter.resolve(null);
      waiter = waiters.shift();
    }
  });
  proc.stderr?.setEncoding("utf-8");
  proc.stderr?.on("data", (chunk: string) => {
    stderrBuf = (stderrBuf + chunk).slice(-STDERR_CAP);
  });
  proc.on("error", (error) => {
    failAll(error);
    finish({ code: null, signal: null });
  });
  proc.on("close", (code, signal) => {
    finish({ code, signal });
  });

  const finish = (info: ExitInfo): void => {
    options.signal?.removeEventListener("abort", onAbort);
    if (!exit) {
      exit = info;
    }
    finishingLogin = false;
    for (const waiter of [...exitWaiters]) waiter.resolve(exit);
    resolveClosed();
  };

  const onAbort = (): void => {
    handle.cancel();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      queueMicrotask(onAbort);
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const handle: ChildHandle = {
    async writeLine(line: string): Promise<void> {
      if (failed) throw failed;
      if (cancelled || options.signal?.aborted) throw cancelledError();
      const stdin = proc.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) {
        throw new Error("Child stdin is closed");
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          pendingWrites.delete(onFailure);
          if (error) reject(error);
          else resolve();
        };
        const onFailure = (error: Error): void => finish(error);
        const timer = setTimeout(() => {
          terminate(timeoutError("native stdin did not accept a frame within the request timeout"));
        }, options.timeoutMs);
        timer.unref();
        pendingWrites.add(onFailure);
        try {
          stdin.write(`${line}\n`, (error) => {
            if (error) terminate(error);
            else finish();
          });
        } catch (error) {
          terminate(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },

    closeStdin(): void {
      proc.stdin?.end();
    },

    async nextLine(): Promise<string | null> {
      for (;;) {
        if (failed) throw failed;
        if (cancelled || options.signal?.aborted) {
          throw cancelledError();
        }
        const queued = queue.shift();
        if (queued !== undefined) {
          return queued;
        }
        if (stdoutClosed) {
          return null;
        }
        if (idleLeft() <= 0 && !extendForLogin()) {
          terminate(timeoutError("no native output within the request timeout"));
          throw failed;
        }
        const result = await new Promise<string | null>((resolve, reject) => {
          const waiter = {
            resolve: (line: string | null) => {
              clearTimeout(timer);
              resolve(line);
            },
            reject: (error: Error) => {
              clearTimeout(timer);
              reject(error);
            },
          };
          const onIdle = (): void => {
            // The deadline can have moved since the timer was set.
            if (idleLeft() > 0 || extendForLogin()) {
              timer = setTimeout(onIdle, idleLeft());
              timer.unref();
              return;
            }
            const index = waiters.indexOf(waiter);
            if (index !== -1) waiters.splice(index, 1);
            terminate(timeoutError("no native output within the request timeout"));
            waiter.reject(failed!);
          };
          let timer = setTimeout(onIdle, idleLeft());
          timer.unref();
          waiters.push(waiter);
        });
        if (result !== null) {
          return result;
        }
        // EOF marker arrived while waiting.
        if (stdoutClosed && queue.length === 0) {
          return null;
        }
      }
    },

    wait(): Promise<ExitInfo> {
      if (failed) return Promise.reject(failed);
      if (exit) return Promise.resolve(exit);
      return new Promise((resolve, reject) => {
        const settle = (): void => {
          clearTimeout(timer);
          exitWaiters.delete(waiter);
        };
        const waiter = {
          resolve: (info: ExitInfo) => {
            settle();
            resolve(info);
          },
          reject: (error: Error) => {
            settle();
            reject(error);
          },
        };
        const timer = setTimeout(() => {
          terminate(timeoutError("native process did not close within the request timeout"));
        }, options.timeoutMs);
        timer.unref();
        exitWaiters.add(waiter);
      });
    },

    loginSettled(): Promise<void> {
      loginWaits += 1;
      return new Promise((resolve) => afterLogin(() => {
        loginWaits -= 1;
        poke();
        resolve();
      }));
    },

    cancel(): void {
      if (cancelled || exit) return;
      cancelled = true;
      terminate(cancelledError());
    },

    get finishingLogin(): boolean {
      return finishingLogin;
    },

    closed,

    get exitInfo(): ExitInfo | null {
      return exit;
    },

    stderrTail(maxChars = 300): string {
      return stderrBuf.slice(-maxChars);
    },
  };
  return handle;
}
