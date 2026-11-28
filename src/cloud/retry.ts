// A VM boots before this computer's tunnel reaches it, so a hosted session's first call to the gateway can come too early.

/** Retries while the connection itself fails. An answer from the server, even a refusal, is returned or thrown at once. */
export async function retryConnect<T>(fn: () => Promise<T>, opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void>; onRetry?: (attempt: number) => void } = {}): Promise<T> {
  const attempts = opts.attempts ?? 120;
  const delayMs = opts.delayMs ?? 3000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) {
      const unreachable = e instanceof TypeError && /fetch failed/.test(e.message);
      if (!unreachable || i >= attempts) throw e;
      opts.onRetry?.(i);
      await sleep(delayMs);
    }
  }
}
