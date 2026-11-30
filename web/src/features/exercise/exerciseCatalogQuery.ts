import { queryOptions } from "@tanstack/react-query";
import { api } from "../../api/client";
import type { Exercise, PageResult } from "../../api/types";

export function exerciseCatalogQuery({ size, keyword = "", page = 1 }: {
  size: number;
  keyword?: string;
  page?: number;
}) {
  const params = new URLSearchParams({ size: String(size) });
  if (keyword) params.set("keyword", keyword);
  if (page > 1) params.set("page", String(page));
  return queryOptions({
    queryKey: ["exercise-catalog", size, keyword, page],
    queryFn: ({ signal }) => api<PageResult<Exercise>>(`/exercises?${params}`, { signal }),
  });
}
