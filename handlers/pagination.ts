/**
 * Pagination helper for Heliactyl Next API
 */

import type { NextFunction, Request, Response } from "express";

export interface PaginationMetadata {
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

export interface PaginatedResult<T> {
  data: T[];
  pagination: PaginationMetadata;
}

export interface PaginationOptions {
  defaultPage?: number;
  defaultPerPage?: number;
  maxPerPage?: number;
  pageParam?: string;
  perPageParam?: string;
}

export interface PaginationParams {
  page: number;
  perPage: number;
}

export interface PaginatedRequest extends Request {
  pagination?: PaginationParams;
}

/**
 * Paginate an array of data
 */
export function paginate<T>(
  data: readonly T[],
  page: number | string = 1,
  perPage: number | string = 20,
  maxPerPage = 100,
): PaginatedResult<T> {
  // Validate and sanitize inputs
  const currentPage = Math.max(1, Number.parseInt(String(page), 10) || 1);
  const itemsPerPage = Math.min(
    Math.max(1, Number.parseInt(String(perPage), 10) || 20),
    maxPerPage,
  );

  const total = data.length;
  const totalPages = Math.ceil(total / itemsPerPage);

  // Adjust page if it exceeds total pages
  const adjustedPage = Math.min(currentPage, Math.max(1, totalPages));

  // Calculate slice indices
  const startIndex = (adjustedPage - 1) * itemsPerPage;
  const endIndex = startIndex + itemsPerPage;

  // Slice the data
  const paginatedData = data.slice(startIndex, endIndex);

  return {
    data: paginatedData,
    pagination: {
      page: adjustedPage,
      perPage: itemsPerPage,
      total,
      totalPages,
      hasNextPage: adjustedPage < totalPages,
      hasPrevPage: adjustedPage > 1,
    },
  };
}

/**
 * Extract pagination parameters from request query
 */
export function getPaginationParams(
  query: Record<string, unknown>,
  options: PaginationOptions = {},
): PaginationParams {
  const {
    defaultPage = 1,
    defaultPerPage = 20,
    maxPerPage = 100,
    pageParam = "page",
    perPageParam = "per_page",
  } = options;

  const page = Math.max(1, Number.parseInt(String(query[pageParam] ?? ""), 10) || defaultPage);
  const perPage = Math.min(
    Math.max(1, Number.parseInt(String(query[perPageParam] ?? ""), 10) || defaultPerPage),
    maxPerPage,
  );

  return { page, perPage };
}

/**
 * Create pagination middleware for Express
 */
export function createPaginationMiddleware(
  options: PaginationOptions = {},
): (req: PaginatedRequest, res: Response, next: NextFunction) => void {
  return (req: PaginatedRequest, _res: Response, next: NextFunction): void => {
    req.pagination = getPaginationParams(req.query as Record<string, unknown>, options);
    next();
  };
}

export default {
  paginate,
  getPaginationParams,
  createPaginationMiddleware,
};
