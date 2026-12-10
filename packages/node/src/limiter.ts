// The Workers rate limiting binding's interface ({ limit({ key }) } -> { success }), as a fixed window per key in
// memory: `limit` calls per `periodMs`. Counts are lost on a restart, which is fine for a brake.
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export function memoryLimiter(limit: number, periodMs: number, now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    async limit({ key }) {
      const at = now();
      let window = windows.get(key);
      if (!window || at - window.start >= periodMs) {
        if (windows.size > 10_000) for (const [k, w] of windows) if (at - w.start >= periodMs) windows.delete(k);
        window = { start: at, count: 0 };
        windows.set(key, window);
      }
      window.count += 1;
      return { success: window.count <= limit };
    }
  };
}
