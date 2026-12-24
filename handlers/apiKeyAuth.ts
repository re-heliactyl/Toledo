import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import loadConfig from "./config.ts";

const PLACEHOLDER_KEY = "YOUR_API_KEY";
const settings = loadConfig("./config.toml");

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * Bearer key check for API v5. Reads the live config on every request so that
 * disabling the API or changing the key takes effect without a restart.
 */
export function authenticateApiKey(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized: Missing API Key" });
  }

  const config = settings.api?.client?.api as { enabled?: unknown; code?: unknown } | undefined;
  if (config?.enabled !== true) {
    return res.status(403).json({ error: "Forbidden: API is disabled" });
  }

  const key = config.code;
  if (typeof key !== "string" || !key || key === PLACEHOLDER_KEY || !safeEqual(header.slice(7), key)) {
    return res.status(403).json({ error: "Forbidden: Invalid API Key" });
  }
  return next();
}
