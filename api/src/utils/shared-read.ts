/**
 * One answer for everyone who polls the same thing: callers share the read that
 * is running, and its result until it is `ttlMs` old.
 */
export class SharedRead<T> {
  private last: { value: T } | null = null;
  private current: { value: Promise<T>; expiresAt: number; started: boolean } | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly ttlMs: number, private readonly read: () => Promise<T>) {}

  get(): Promise<T> {
    if (this.current && Date.now() < this.current.expiresAt) return this.current.value;
    const entry = { value: null as unknown as Promise<T>, expiresAt: Infinity, started: false };
    const start = () => {
      entry.started = true;
      return this.read();
    };
    entry.value = this.running ? this.running.then(start) : start();
    this.current = entry;
    const running = entry.value.then(
      (value) => {
        this.last = { value };
        entry.expiresAt = Date.now() + this.ttlMs;
      },
      () => { entry.expiresAt = 0; },
    ).finally(() => { if (this.running === running) this.running = null; });
    this.running = running;
    return entry.value;
  }

  /** The last answer at once, also when it is out of date: a new one is then on its way for the next caller. */
  async latest(): Promise<T> {
    const answer = this.get();
    if (!this.last) return answer;
    answer.catch(() => {});
    return this.last.value;
  }

  /**
   * What is known is out of date. A read that is running cannot be stopped, so
   * the next one waits for it: with a change every second and a read of ten
   * seconds, starting anew each time piles up reads until nothing answers.
   */
  clear(): void {
    if (this.current?.started) this.current = null;
  }
}
