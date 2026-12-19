/**
 * @fileoverview Compact Rust-inspired logging system for Heliactyl Next
 * @module handlers/console
 * @version 3.0.0
 */

import chalk from "./colors.ts";
import path from "path";
import fsSync from "fs";
import type { NextFunction, Request, Response } from "express";

// Create logs directory if it doesn't exist
const logsDir = path.join(process.cwd(), "logs");
if (!fsSync.existsSync(logsDir)) {
  fsSync.mkdirSync(logsDir, { recursive: true });
}

/**
 * Error filter patterns
 */
const ERROR_FILTERS = {
  patterns: [
    "'app' is missing 'framework'",
    "Bun.serve() needs either",
    "routes object",
    "fetch handler",
    "ERR_INVALID_ARG_TYPE",
    "Learn more at https://bun.sh/docs/api/http",
    "TypeError: Bun.serve()",
    "Or a fetch handler",
  ],

  shouldFilter: (error: unknown): boolean => {
    if (!error) return false;
    let errorString: string;
    if (typeof error === "string") {
      errorString = error;
    } else if (error instanceof Error) {
      errorString = error.message || error.stack || "";
    } else {
      errorString = JSON.stringify(error) ?? String(error);
    }
    return ERROR_FILTERS.patterns.some((pattern) => errorString.includes(pattern));
  },
};

// Request loggers must not persist credentials or session identifiers from URLs.
// This keeps the existing LootLabs query-secret compatibility without writing the
// secret to application logs; upstream proxies may still need TLS/log hygiene.
export function sanitizeRequestUrlForLog(rawUrl: string): string {
  return rawUrl.replace(
    /([?&](?:secret|sig|token|puid|unique_id|subid|click_id|ip|lootlabs_session)=)[^&]*/gi,
    "$1[REDACTED]",
  );
}

let consoleIntercepted = false;
let processHandlersInstalled = false;

/**
 * Logger class with Rust-like formatting
 */
export class RustStyleLogger {
  private readonly logFile: string;
  private readonly errorFile: string;
  private readonly logStream: fsSync.WriteStream;
  private readonly errorStream: fsSync.WriteStream;

  constructor() {
    this.logFile = path.join("logs", "combined.log");
    this.errorFile = path.join("logs", "error.log");
    this.logStream = fsSync.createWriteStream(this.logFile, { flags: "a" });
    this.errorStream = fsSync.createWriteStream(this.errorFile, { flags: "a" });
    this.logStream.on("error", () => {});
    this.errorStream.on("error", () => {});

    // Intercept console methods once
    this.interceptConsole();

    // Intercept process errors once without wiping existing handlers
    this.setupProcessHandlers();
  }

  /**
   * Format timestamp like "2025-05-14 12:55:40"
   */
  getTimestamp(): string {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    const hours = String(now.getHours()).padStart(2, "0");
    const minutes = String(now.getMinutes()).padStart(2, "0");
    const seconds = String(now.getSeconds()).padStart(2, "0");

    return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
  }

  /**
   * Format log message with timestamp, level, and message
   */
  formatLogMessage(_level: string, message: string, _color = "#ffffff"): string {
    const timestamp = this.getTimestamp();
    const formattedTimestamp = chalk.hex("#888888")(timestamp);

    return `${formattedTimestamp} ${message}`;
  }

  /**
   * Write log to console and file
   */
  log(
    level: string,
    message: string,
    metadata: Record<string, unknown> = {},
    color = "#ffffff",
  ): void {
    // Skip filtered errors
    if (level === "ERR" && ERROR_FILTERS.shouldFilter(message)) {
      return;
    }

    // Format message with metadata
    let formattedMessage = message;
    if (metadata && Object.keys(metadata).length > 0) {
      formattedMessage += ` ${JSON.stringify(metadata)}`;
    }

    // Console output with color
    const consoleMessage = this.formatLogMessage(level, formattedMessage, color);
    process.stdout.write(consoleMessage + "\n");

    // File output without color (buffered append stream)
    const fileMessage = `${this.getTimestamp()} ${level} ${formattedMessage}\n`;
    this.logStream.write(fileMessage);

    // Write errors to error log
    if (level === "ERR") {
      this.errorStream.write(fileMessage);
    }
  }

  /**
   * Log info message
   */
  info(message: string, metadata: Record<string, unknown> = {}): void {
    this.log("INF", message, metadata, "#00b0ff");
  }

  /**
   * Log debug message
   */
  debug(message: string, metadata: Record<string, unknown> = {}): void {
    this.log("DBG", message, metadata, "#9e9e9e");
  }

  /**
   * Log warning message
   */
  warn(message: string, metadata: Record<string, unknown> = {}): void {
    this.log("WRN", message, metadata, "#ffae00");
  }

  /**
   * Log error message
   */
  error(message: string, error: unknown = {}): void {
    let errorMessage = message;
    let metadata: Record<string, unknown> = {};

    if (error instanceof Error) {
      errorMessage += `: ${error.message}`;
      metadata.stack = error.stack;
    } else if (error && typeof error === "object") {
      metadata = error as Record<string, unknown>;
    } else if (error) {
      errorMessage += `: ${String(error)}`;
    }

    this.log("ERR", errorMessage, metadata, "#ff4b4b");
  }

  /**
   * Express request logger middleware
   */
  requestLogger() {
    return (req: Request, res: Response, next: NextFunction): void => {
      const startTime = process.hrtime();

      // Record response finish
      res.on("finish", () => {
        const hrTime = process.hrtime(startTime);
        const duration = (hrTime[0] * 1000 + hrTime[1] / 1000000).toFixed(2);

        let color = "#00b0ff"; // Default blue
        if (res.statusCode >= 500) color = "#ff4b4b";
        else if (res.statusCode >= 400) color = "#ffae00";
        else if (res.statusCode >= 300) color = "#9e9e9e";
        else if (res.statusCode >= 200) color = "#00c853";

        // Create HTTP log message similar to the rust format
        const httpMethod = chalk.hex(color)(req.method);
        this.log(
          "INF",
          `${httpMethod} ${sanitizeRequestUrlForLog(req.originalUrl)} ${chalk.gray("(" + res.statusCode + ", " + duration + "ms)")}`,
        );
      });

      next();
    };
  }

  /**
   * Track requests with websocket
   */
  wsRequestLogger(_ws: unknown, req?: { originalUrl?: string; url?: string }): void {
    const requestUrl = sanitizeRequestUrlForLog(req?.originalUrl || req?.url || "unknown");
    this.log("INF", `WS ${requestUrl}`, {}, "#00b0ff");
  }

  /**
   * Override console methods
   */
  interceptConsole(): void {
    if (consoleIntercepted) {
      return;
    }
    consoleIntercepted = true;
    const formatArgs = (args: unknown[]): string =>
      args
        .map((arg) => (typeof arg === "object" ? JSON.stringify(arg, null, 2) : String(arg)))
        .join(" ");

    console.log = (...args: unknown[]): void => {
      const message = formatArgs(args);
      if (!ERROR_FILTERS.shouldFilter(message)) {
        this.info(message);
      }
    };

    console.info = (...args: unknown[]): void => {
      this.info(formatArgs(args));
    };

    console.warn = (...args: unknown[]): void => {
      const message = formatArgs(args);
      if (!ERROR_FILTERS.shouldFilter(message)) {
        this.warn(message);
      }
    };

    console.error = (...args: unknown[]): void => {
      if (args.length === 0) return;

      const message = typeof args[0] === "string" ? args[0] : String(args[0]);
      const error = args.length > 1 ? args[1] : null;

      if (!ERROR_FILTERS.shouldFilter(message) && !ERROR_FILTERS.shouldFilter(error)) {
        this.error(message, error);
      }
    };

    console.debug = (...args: unknown[]): void => {
      this.debug(formatArgs(args));
    };
  }

  /**
   * Setup process error handlers
   */
  setupProcessHandlers(): void {
    if (processHandlersInstalled) {
      return;
    }
    processHandlersInstalled = true;

    const errorHandler = (error: unknown): void => {
      if (ERROR_FILTERS.shouldFilter(error)) {
        return;
      }
      this.error("Process error", error);
    };

    // Add filtered handlers without removing existing application listeners
    process.on("uncaughtException", errorHandler);
    process.on("unhandledRejection", errorHandler);
  }
}

let singletonLogger: RustStyleLogger | null = null;

/**
 * Return the singleton logger instance
 */
export function createLogger(): RustStyleLogger {
  if (!singletonLogger) {
    singletonLogger = new RustStyleLogger();
  }
  return singletonLogger;
}

export default createLogger;
