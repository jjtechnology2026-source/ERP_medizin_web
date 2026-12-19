/** Aplicación donde se muestra el catálogo de tutoriales. */
export type TutorialSurface = "erp" | "admin";

/** Proveedor del video: `youtube` se reproduce embebido; el resto, como enlace. */
export type TutorialProvider = "youtube" | "bunny";

/** Tutorial tal como lo sirve `GET /admin/tutorials?surface=`. */
export interface Tutorial {
  id: string;
  title: string;
  description?: string | null;
  provider: TutorialProvider;
  videoId: string;
  surface: TutorialSurface;
  module?: string | null;
  tags: string[];
  sortOrder: number;
}
