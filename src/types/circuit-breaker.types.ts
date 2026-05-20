export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerConfig {
  readonly name: string;
  readonly failureThreshold: number;
  readonly successThreshold: number;
  /** How long (ms) the breaker stays OPEN before probing. */
  readonly timeoutMs: number;
  /** Rolling window (ms) within which failures are counted. */
  readonly rollingWindowMs: number;
}

export interface CircuitBreakerStatus {
  readonly state: CircuitBreakerState;
  readonly failures: number;
  readonly successes: number;
  readonly lastFailureAt: number;
  readonly stateChangedAt: number;
}

export class CircuitOpenError extends Error {
  public readonly breakerName: string;
  public readonly breakerState: CircuitBreakerState;

  constructor(breakerName: string, state: CircuitBreakerState) {
    super(`Circuit breaker '${breakerName}' is ${state} — request rejected`);
    this.name = 'CircuitOpenError';
    this.breakerName = breakerName;
    this.breakerState = state;
  }
}
