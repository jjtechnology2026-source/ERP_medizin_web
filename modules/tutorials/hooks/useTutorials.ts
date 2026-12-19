import { useApiQuery } from "@/modules/core/hooks/useApi";
import type { Tutorial, TutorialSurface } from "../types";

/**
 * Raw shape of `GET /admin/tutorials`. Both casings are accepted on purpose: a
 * serializer change would otherwise leave the panel silently empty.
 */
type RawTutorial = Partial<Tutorial> & { video_id?: string; sort_order?: number };

export function normalizeTutorial(raw: RawTutorial): Tutorial {
  return {
    id: String(raw.id ?? ""),
    title: raw.title ?? "Tutorial sin título",
    description: raw.description ?? null,
    provider: raw.provider === "bunny" ? "bunny" : "youtube",
    videoId: String(raw.videoId ?? raw.video_id ?? ""),
    surface: raw.surface === "admin" ? "admin" : "erp",
    module: raw.module ?? null,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === "string") : [],
    sortOrder: Number(raw.sortOrder ?? raw.sort_order ?? 0),
  };
}

/**
 * Catalog of tutorials for one surface. The backend already filters by surface,
 * `active` and order; here we only normalize and drop rows without a video id,
 * which could not be played at all.
 */
export function useTutorials(surface: TutorialSurface) {
  const query = useApiQuery<RawTutorial[]>(["tutorials", surface], "/admin/tutorials", {
    params: { surface },
    staleTime: 5 * 60 * 1000,
  });

  const tutorials = (query.data ?? [])
    .map(normalizeTutorial)
    .filter((tutorial) => tutorial.videoId !== "");

  return { ...query, tutorials };
}
