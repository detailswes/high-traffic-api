import { redis } from '../infrastructure/redis.client.js';
import { CircuitBreaker, createCircuitBreaker } from './circuit-breaker.js';

/**
 * Named circuit breakers for the three primary external service integrations.
 *
 * Each breaker is a singleton scoped to this process. State is shared across
 * horizontally-scaled instances via Redis.
 */

let _paymentBreaker: CircuitBreaker | undefined;
let _aiBreaker: CircuitBreaker | undefined;
let _notificationBreaker: CircuitBreaker | undefined;

export function getPaymentBreaker(): CircuitBreaker {
  if (_paymentBreaker === undefined) {
    _paymentBreaker = createCircuitBreaker('payment-api', redis, {
      failureThreshold: 3,
      successThreshold: 1,
      timeoutMs: 15_000, // Payment circuits recover faster
    });
  }
  return _paymentBreaker;
}

export function getAiBreaker(): CircuitBreaker {
  if (_aiBreaker === undefined) {
    _aiBreaker = createCircuitBreaker('ai-api', redis, {
      failureThreshold: 5,
      successThreshold: 2,
      timeoutMs: 60_000, // AI providers can be slow to recover
    });
  }
  return _aiBreaker;
}

export function getNotificationBreaker(): CircuitBreaker {
  if (_notificationBreaker === undefined) {
    _notificationBreaker = createCircuitBreaker('notification-api', redis);
  }
  return _notificationBreaker;
}

export function getAllBreakers(): CircuitBreaker[] {
  return [getPaymentBreaker(), getAiBreaker(), getNotificationBreaker()];
}
