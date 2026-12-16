/** Wall-clock milliseconds per named phase. `totalMs` covers the whole unit. */
export type PhaseTimings = Record<string, number>;

const round = (ms: number) => Math.round(Math.max(0, ms) * 100) / 100;

/** Sums every key of `delta` into `target`, including `totalMs`. */
export function addPhaseTimings(target: PhaseTimings, delta: PhaseTimings | undefined): PhaseTimings {
    for (const [phase, ms] of Object.entries(delta ?? {})) {
        if (Number.isFinite(ms)) target[phase] = round((target[phase] ?? 0) + ms);
    }
    return target;
}

export class PhaseTimer {
    readonly timings: PhaseTimings = {};
    private readonly startedAt = performance.now();

    async time<T>(phase: string, run: () => Promise<T>): Promise<T> {
        const start = performance.now();
        try {
            return await run();
        } finally {
            this.add(phase, performance.now() - start);
        }
    }

    timeSync<T>(phase: string, run: () => T): T {
        const start = performance.now();
        try {
            return run();
        } finally {
            this.add(phase, performance.now() - start);
        }
    }

    add(phase: string, ms: number): void {
        addPhaseTimings(this.timings, { [phase]: ms });
    }

    /** Folds a nested unit's phases in. Its `totalMs` is already inside this timer's own total. */
    merge(nested: PhaseTimings | undefined): void {
        const { totalMs: _nestedTotal, ...phases } = nested ?? {};
        addPhaseTimings(this.timings, phases);
    }

    finish(): PhaseTimings {
        this.timings.totalMs = round(performance.now() - this.startedAt);
        return this.timings;
    }
}
