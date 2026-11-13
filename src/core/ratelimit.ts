// Limiteur de débit en mémoire : N requêtes par fenêtre de temps et par clé (adresse IP).
// Suffisant pour un seul processus et peu d'utilisateurs. La mémoire utilisée est bornée.

interface Bucket {
  count: number;
  resetAt: number; // millisecondes
}

export interface RateDecision {
  readonly allowed: boolean;
  /** Secondes à attendre avant de réessayer (0 si autorisé). */
  readonly retryAfter: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  hit(key: string, nowMs: number = Date.now()): RateDecision {
    let bucket = this.buckets.get(key);
    if (bucket === undefined || bucket.resetAt <= nowMs) {
      if (bucket === undefined && this.buckets.size >= this.maxKeys) this.evict(nowMs);
      bucket = { count: 0, resetAt: nowMs + this.windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > this.limit) {
      return { allowed: false, retryAfter: Math.ceil((bucket.resetAt - nowMs) / 1000) };
    }
    return { allowed: true, retryAfter: 0 };
  }

  /** Libère de la place : fenêtres expirées d'abord, sinon les plus anciennes. */
  private evict(nowMs: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= nowMs) this.buckets.delete(key);
    }
    // Une Map garde l'ordre d'insertion : les premières clés sont les plus anciennes.
    for (const key of this.buckets.keys()) {
      if (this.buckets.size < this.maxKeys) break;
      this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}
