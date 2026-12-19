import { rateLimit, type RateLimitRequestHandler } from "express-rate-limit";

export interface AuthRateLimitOptions {
  windowMs: number;
  limit: number;
}

export function createAuthRateLimit({
  windowMs,
  limit,
}: AuthRateLimitOptions): RateLimitRequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many requests. Please try again later." },
  });
}

export const loginRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 10 });
export const registerRateLimit = createAuthRateLimit({ windowMs: 60 * 60 * 1000, limit: 5 });
export const resetRequestRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 5 });
export const resetConsumeRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 10 });
export const magicLinkRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 5 });
export const magicLoginRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 10 });
export const pwaAuthExchangeRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 120 });
export const adminWriteRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 30 });
export const financialRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 20 });
export const preferenceWriteRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 30 });
export const lootlabsStartRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 20 });
export const lootlabsCallbackRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 60 });

export default {
  createAuthRateLimit,
  loginRateLimit,
  registerRateLimit,
  resetRequestRateLimit,
  resetConsumeRateLimit,
  magicLinkRateLimit,
  magicLoginRateLimit,
  pwaAuthExchangeRateLimit,
  adminWriteRateLimit,
  financialRateLimit,
  preferenceWriteRateLimit,
  lootlabsStartRateLimit,
  lootlabsCallbackRateLimit,
};
