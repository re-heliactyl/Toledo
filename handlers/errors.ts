/**
 * Safely extract a human-readable message from an unknown thrown value.
 */
export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Safely extract the `code` property from an unknown error object (e.g. Node `ENOENT`,
 * Prisma `P2002`, Discord API error codes).
 */
export function getErrorCode(error: unknown): unknown {
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: unknown }).code;
  }
  return undefined;
}
