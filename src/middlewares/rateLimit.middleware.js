import rateLimit from 'express-rate-limit';

export function createIpRateLimiter({ windowMs, max, message }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    validate: {
      xForwardedForHeader: process.env.TRUST_PROXY !== undefined,
    },
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        message,
      });
    },
  });
}

export const forgotPasswordIpLimiter = createIpRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many password reset requests from this IP. Please try again later.',
});

export const verifyOtpIpLimiter = createIpRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many OTP verification attempts from this IP. Please try again later.',
});

export const resetPasswordIpLimiter = createIpRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many password reset submissions from this IP. Please try again later.',
});

/**
 * Atomically consumes one unit from a persistent MongoDB rate-limit bucket.
 * Handles expired buckets that MongoDB's background TTL thread has not swept yet.
 */
export async function consumeRateLimit({ RateLimitModel, key, limit, windowMs, now = new Date() }) {
  const newResetAt = new Date(now.getTime() + windowMs);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await RateLimitModel.deleteOne({ key, resetAt: { $lte: now } });

    try {
      const bucket = await RateLimitModel.findOneAndUpdate(
        { key },
        {
          $inc: { count: 1 },
          $setOnInsert: { resetAt: newResetAt },
        },
        { upsert: true, returnDocument: 'after' }
      );

      const resetTimeMs = new Date(bucket.resetAt).getTime();
      const retryAfterSeconds = Math.max(1, Math.ceil((resetTimeMs - now.getTime()) / 1000));

      return {
        allowed: bucket.count <= limit,
        count: bucket.count,
        remaining: Math.max(0, limit - bucket.count),
        retryAfterSeconds,
      };
    } catch (error) {
      if (error?.code === 11000 && attempt === 0) {
        continue;
      }
      throw error;
    }
  }

  return {
    allowed: false,
    count: limit + 1,
    remaining: 0,
    retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
  };
}

export async function refundRateLimit({ RateLimitModel, key }) {
  await RateLimitModel.deleteOne({ key });
}
