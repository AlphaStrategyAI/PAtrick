export class QuotaExceededError extends Error {
  readonly code = 'QUOTA_EXCEEDED' as const;
  readonly provider: string;
  readonly statusCode: number | null;
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    details: {
      provider?: string;
      statusCode?: number | null;
      retryAfterMs?: number | null;
      cause?: unknown;
    } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'QuotaExceededError';
    this.provider = details.provider ?? 'unknown';
    this.statusCode = details.statusCode ?? null;
    this.retryAfterMs = details.retryAfterMs ?? null;
  }
}

const QUOTA_EXHAUSTION_PATTERNS: readonly RegExp[] = [
  /\binsufficient_quota\b/i,
  /\bquota_exceeded\b/i,
  /exceeded your current quota/i,
  /credit balance is too low/i,
  /insufficient (?:credits?|balance|funds)\b/i,
  /billing_hard_limit_reached/i,
  /hard limit.*billing/i,
  /payment required/i,
  /余额不足/u,
  /配额不足/u,
  /额度(?:已用尽|不足)/u,
];

export function isQuotaExceededError(error: unknown): error is QuotaExceededError {
  if (error instanceof QuotaExceededError) return true;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return (error as { code?: unknown }).code === 'QUOTA_EXCEEDED';
  }
  return false;
}

export function parseRetryAfterMs(headerValue: string | null | undefined): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1_000);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

export function classifyQuotaError(input: {
  statusCode?: number | null;
  message?: string | null;
  provider?: string;
  retryAfterMs?: number | null;
  cause?: unknown;
}): QuotaExceededError | null {
  if (isQuotaExceededError(input.cause)) {
    return input.cause;
  }
  const message = (input.message ?? '').trim();
  const statusCode = input.statusCode ?? null;

  if (statusCode === 402) {
    return new QuotaExceededError(
      message ? `QUOTA_EXCEEDED: ${message}` : 'QUOTA_EXCEEDED (HTTP 402)',
      {
        provider: input.provider,
        statusCode: 402,
        retryAfterMs: input.retryAfterMs ?? null,
        cause: input.cause,
      },
    );
  }

  if (message && QUOTA_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(message))) {
    return new QuotaExceededError(
      `QUOTA_EXCEEDED: ${message}`,
      {
        provider: input.provider,
        statusCode,
        retryAfterMs: input.retryAfterMs ?? null,
        cause: input.cause,
      },
    );
  }

  return null;
}
