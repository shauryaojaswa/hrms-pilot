'use client';
import { useState } from 'react';

export interface UsePaginationResult {
  page: number;
  pageSize: number;
  nextPage: () => void;
  prevPage: () => void;
  setPage: (p: number) => void;
  query: string;
}

export function usePagination(initialPageSize = 20): UsePaginationResult {
  const [page, setPage] = useState(1);
  const [pageSize] = useState(initialPageSize);
  const query = `page=${page}&pageSize=${pageSize}`;
  return {
    page,
    pageSize,
    nextPage: () => setPage((p) => p + 1),
    prevPage: () => setPage((p) => Math.max(1, p - 1)),
    setPage,
    query,
  };
}