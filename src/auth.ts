// Standalone security and concurrency helpers shared by the Durable Object and unit tests.

export const LOGIN_WINDOW_MS = 15 * 60_000;
export const LOGIN_MAX_FAILURES = 10;

export type LoginResult = "ok" | "wrong" | "locked";

export function createSerializer() {
  let queue: Promise<unknown> = Promise.resolve();
  return function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

export async function attemptLogin(opts: {
  given: string;
  password: string;
  client: string;
  now: number;
  failuresByClient: Record<string, number[]>;
  compare: (a: string, b: string) => Promise<boolean>;
}): Promise<{ result: LoginResult; failuresByClient: Record<string, number[]> }> {
  const pruned: Record<string, number[]> = {};
  for (const [key, times] of Object.entries(opts.failuresByClient)) {
    const recent = times.filter((t) => opts.now - t < LOGIN_WINDOW_MS);
    if (recent.length > 0) pruned[key] = recent;
  }
  const attempts = pruned[opts.client] ?? [];
  if (attempts.length >= LOGIN_MAX_FAILURES) {
    return { result: "locked", failuresByClient: pruned };
  }
  if (await opts.compare(opts.given, opts.password)) {
    return { result: "ok", failuresByClient: pruned };
  }
  pruned[opts.client] = [...attempts, opts.now];
  return { result: "wrong", failuresByClient: pruned };
}
