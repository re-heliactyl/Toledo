/**
 * Cache handler for Heliactyl Next
 * Provides Redis-based caching with fallback to memory
 */

import { Redis } from "ioredis";
import { LRUCache } from "lru-cache";
import loadConfig from "./config.ts";

const settings = loadConfig("./config.toml");

export class CacheManager {
  private redis: Redis | null = null;
  private readonly memoryCache: LRUCache<string, NonNullable<unknown>>;
  private isConnected = false;
  private fallbackMode = false;

  constructor() {
    this.memoryCache = new LRUCache<string, NonNullable<unknown>>({
      max: 500,
      ttl: 1000 * 60 * 5, // 5 minutes default
      updateAgeOnGet: true,
      updateAgeOnHas: true,
    });

    void this.init();
  }

  async init(): Promise<void> {
    try {
      // Check if Redis is configured
      if (settings.redis?.enabled && settings.redis?.host) {
        this.redis = new Redis({
          host: settings.redis.host,
          port: settings.redis.port || 6379,
          password: settings.redis.password || undefined,
          db: settings.redis.db || 0,
          retryStrategy: (times: number) => {
            if (times > 3) {
              console.warn("[Cache] Redis connection failed, using memory fallback");
              this.fallbackMode = true;
              return null;
            }
            return Math.min(times * 100, 3000);
          },
          maxRetriesPerRequest: 3,
        });

        this.redis.on("connect", () => {
          console.log("[Cache] Redis connected");
          this.isConnected = true;
          this.fallbackMode = false;
        });

        this.redis.on("error", (err: Error) => {
          console.error("[Cache] Redis error:", err.message);
          this.fallbackMode = true;
        });

        this.redis.on("close", () => {
          console.warn("[Cache] Redis connection closed, using fallback");
          this.isConnected = false;
          this.fallbackMode = true;
        });
      } else {
        console.log("[Cache] Redis not configured, using memory cache only");
        this.fallbackMode = true;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Cache] Failed to initialize Redis:", message);
      this.fallbackMode = true;
    }
  }

  /**
   * Get value from cache
   */
  async get<T = unknown>(key: string): Promise<T | null> {
    try {
      if (this.redis && this.isConnected && !this.fallbackMode) {
        const value = await this.redis.get(key);
        if (value) {
          return JSON.parse(value) as T;
        }
      }

      // Fallback to memory cache
      const memValue = this.memoryCache.get(key);
      return memValue !== undefined ? (memValue as T) : null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Cache] Get error:", message);
      const memValue = this.memoryCache.get(key);
      return memValue !== undefined ? (memValue as T) : null;
    }
  }

  /**
   * Set value in cache
   */
  async set(key: string, value: unknown, ttl = 300): Promise<void> {
    try {
      if (this.redis && this.isConnected && !this.fallbackMode) {
        const serialized = JSON.stringify(value);
        await this.redis.setex(key, ttl, serialized);
      }

      // Always set in memory cache as backup
      if (value !== null && value !== undefined) {
        this.memoryCache.set(key, value as NonNullable<unknown>, { ttl: ttl * 1000 });
      } else {
        this.memoryCache.delete(key);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Cache] Set error:", message);
      // Fallback to memory only
      if (value !== null && value !== undefined) {
        this.memoryCache.set(key, value as NonNullable<unknown>, { ttl: ttl * 1000 });
      } else {
        this.memoryCache.delete(key);
      }
    }
  }

  /**
   * Delete value from cache
   */
  async del(key: string): Promise<void> {
    try {
      if (this.redis && this.isConnected && !this.fallbackMode) {
        await this.redis.del(key);
      }
      this.memoryCache.delete(key);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Cache] Delete error:", message);
      this.memoryCache.delete(key);
    }
  }

  /**
   * Delete keys by pattern
   */
  async delPattern(pattern: string): Promise<void> {
    try {
      if (this.redis && this.isConnected && !this.fallbackMode) {
        // SCAN iterates incrementally; KEYS walks the whole keyspace in one
        // blocking call and stalls every other Redis client while it runs.
        const stream = this.redis.scanStream({ match: pattern, count: 500 });
        for await (const keys of stream) {
          if (Array.isArray(keys) && keys.length > 0) {
            await this.redis.unlink(...(keys as string[]));
          }
        }
      }

      // Clear from memory cache (escape regex metacharacters and expand all '*' wildcards)
      const escapedPattern = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      const regex = new RegExp(`^${escapedPattern}$`);
      for (const key of this.memoryCache.keys()) {
        if (regex.test(key)) {
          this.memoryCache.delete(key);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Cache] Delete pattern error:", message);
    }
  }

  /**
   * Invalidate all cached per-user server lists (e.g., after global SFTP mode or allocation changes).
   */
  async invalidateAllUserServers(): Promise<void> {
    await this.delPattern("ptero:user:*:servers");
  }

  /**
   * Get or set cache value
   */
  async getOrSet<T>(key: string, factory: () => Promise<T>, ttl = 300): Promise<T> {
    const cached = await this.get<T>(key);
    if (cached !== null) {
      return cached;
    }

    const value = await factory();
    if (value !== null && value !== undefined) {
      await this.set(key, value, ttl);
    }
    return value;
  }

  /**
   * Flush all cache
   */
  async flush(): Promise<void> {
    try {
      if (this.redis && this.isConnected && !this.fallbackMode) {
        await this.redis.flushdb();
      }
      this.memoryCache.clear();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Cache] Flush error:", message);
      this.memoryCache.clear();
    }
  }

  /**
   * Check if cache is in fallback mode
   */
  isFallback(): boolean {
    return this.fallbackMode;
  }
}

// Export singleton instance
const cache = new CacheManager();

export default cache;
