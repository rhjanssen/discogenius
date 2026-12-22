/**
 * One answer for everyone who polls the same thing: callers share the read that
 * is running, and its result until it is `ttlMs` old.
 */
export class SharedRead<T> {
  private current: { value: Promise<T>; expiresAt: number } | null = null;

  constructor(private readonly ttlMs: number, private readonly read: () => Promise<T>) {}

  get(): Promise<T> {
    if (this.current && Date.now() < this.current.expiresAt) return this.current.value;
    const entry = { value: this.read(), expiresAt: Infinity };
    this.current = entry;
    entry.value.then(
      () => { entry.expiresAt = Date.now() + this.ttlMs; },
      () => { entry.expiresAt = 0; },
    );
    return entry.value;
  }

  clear(): void {
    this.current = null;
  }
}
