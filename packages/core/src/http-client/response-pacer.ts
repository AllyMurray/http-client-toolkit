/** A server's current quota window. Times are Unix milliseconds. */
export interface ResponseBudget {
  remaining: number;
  resetAt: number;
  limit?: number;
}

/** A shared implementation must reserve each slot atomically. */
export interface ResponsePacer {
  /** Optional synchronous two-phase admission for use with local stores.
   * Preview never spends capacity. Reserve must check and claim the slot atomically.
   */
  checkSlot?(key: string, phase: 'preview' | 'reserve'): number;
  /** Return zero to reserve an attempt, or milliseconds to wait before rechecking. */
  acquire(key: string): number | Promise<number>;
  /** Release a reservation when dispatch is cancelled. Defaults to complete(key). */
  cancel?(key: string): void | Promise<void>;
  /** Complete a reservation, including failures and responses without usable headers. */
  complete(key: string, budget?: ResponseBudget): void | Promise<void>;
}

interface WindowState {
  inFlight: number;
  available: number;
  nextAt: number;
  resetAt: number;
}

export interface InMemoryResponsePacerOptions {
  /**
   * Fraction of the reported total to reserve, rounded up to whole requests.
   * Use 0.1 for 10%. Must be at least 0 and less than 1. Defaults to 0.
   * Without a total limit the pacer uses remaining capacity alone.
   */
  headroom?: number;
}

/** Share an instance between clients that consume the same quotas in one process. */
export class InMemoryResponsePacer implements ResponsePacer {
  private readonly windows = new Map<string, WindowState>();
  private nextCleanup = 0;

  private readonly headroom: number;

  constructor({ headroom = 0 }: InMemoryResponsePacerOptions = {}) {
    this.headroom = headroom;
    if (!Number.isFinite(headroom) || headroom < 0 || headroom >= 1) {
      throw new RangeError('headroom must be in [0, 1)');
    }
  }

  checkSlot(key: string, phase: 'preview' | 'reserve'): number {
    if (phase === 'reserve') return this.acquire(key);
    return Math.max(0, (this.windows.get(key)?.nextAt ?? 0) - Date.now());
  }

  acquire(key: string): number {
    const now = Date.now();
    if (now >= this.nextCleanup) {
      for (const [id, state] of this.windows) {
        if (!state.inFlight && state.resetAt <= now) this.windows.delete(id);
      }
      this.nextCleanup = now + 60_000;
    }
    const state = this.windows.get(key) ?? {
      inFlight: 0,
      available: 0,
      nextAt: 0,
      resetAt: 0,
    };
    if (now < state.resetAt) {
      if (now < state.nextAt) return state.nextAt - now;
      state.available--;
      state.nextAt = this.nextSlot(state, now);
    }
    state.inFlight++;
    this.windows.set(key, state);
    return 0;
  }

  complete(key: string, budget?: ResponseBudget): void {
    const state = this.windows.get(key);
    if (!state) return;
    state.inFlight--;
    const now = Date.now();
    if (budget && budget.resetAt > now) {
      const reserve = Math.ceil((budget.limit ?? 0) * this.headroom);
      const available = Math.max(
        0,
        budget.remaining - reserve - state.inFlight,
      );
      // Late responses must never restore already reserved capacity.
      state.available =
        state.resetAt > now ? Math.min(state.available, available) : available;
      // A delayed report from an older window cannot shorten an active hold.
      state.resetAt = Math.max(state.resetAt, budget.resetAt);
      state.nextAt = this.nextSlot(state, now);
    }
    if (!state.inFlight && state.resetAt <= now) this.windows.delete(key);
  }

  private nextSlot(state: WindowState, now: number): number {
    // Leave one interval after the last usable slot for the reset boundary.
    return now + Math.ceil((state.resetAt - now) / (state.available + 1));
  }
}
