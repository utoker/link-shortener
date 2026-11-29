// Collects how long each step of a request took, for a Server-Timing header
// (browsers show it under the request's Timing tab, and
// scripts/bench-redirect.mjs reports it), e.g.
//   Server-Timing: rl;dur=3.1, cache;dur=2.4, total;dur=3.4, region;desc=iad1
export class ServerTiming {
  private readonly start = performance.now();
  private readonly entries: string[] = [];

  /** Awaits `work` and records how long it took from now, as `name`. */
  async measure<T>(name: string, work: PromiseLike<T>): Promise<T> {
    const started = performance.now();
    try {
      return await work;
    } finally {
      this.entries.push(
        `${name};dur=${(performance.now() - started).toFixed(1)}`,
      );
    }
  }

  header(): string {
    const total = `total;dur=${(performance.now() - this.start).toFixed(1)}`;
    // Vercel sets VERCEL_REGION to the region running the code, like "iad1"
    const region = process.env.VERCEL_REGION;
    return [
      ...this.entries,
      total,
      ...(region ? [`region;desc=${region}`] : []),
    ].join(', ');
  }
}
