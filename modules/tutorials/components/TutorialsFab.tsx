"use client";

import { useEffect, useMemo, useState } from "react";
import { HiOutlineQuestionMarkCircle, HiOutlineSearch, HiOutlineX } from "react-icons/hi";
import ModalWrapper from "@/components/shared/modals/ModalWrapper";
import { useTutorials } from "../hooks/useTutorials";
import type { Tutorial, TutorialSurface } from "../types";

/** Lowercase and accent-free: people type `arqueo`, not `Arqueo`. */
function searchKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/**
 * `youtube-nocookie` keeps the embed from dropping tracking cookies, and `rel=0`
 * stops it from suggesting unrelated videos. Only YouTube plays inline; anything
 * else is offered as a plain link instead of a broken player.
 */
function embedUrl(tutorial: Tutorial): string | null {
  if (tutorial.provider !== "youtube") return null;
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(tutorial.videoId)}?rel=0&autoplay=1`;
}

export default function TutorialsFab({ surface = "erp" }: { surface?: TutorialSurface }) {
  const [isOpen, setIsOpen] = useState(false);
  const [term, setTerm] = useState("");
  const [selected, setSelected] = useState<Tutorial | null>(null);
  const { tutorials, isLoading, isError } = useTutorials(surface);

  const results = useMemo(() => {
    const needle = searchKey(term.trim());
    if (!needle) return tutorials;
    return tutorials.filter((tutorial) =>
      searchKey([tutorial.title, tutorial.description ?? "", tutorial.tags.join(" ")].join(" ")).includes(needle),
    );
  }, [term, tutorials]);

  function close() {
    setIsOpen(false);
    setSelected(null);
    setTerm("");
  }

  useEffect(() => {
    if (!isOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") close();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen]);

  return (
    <>
      {/* Sits above the global order notifications (`bottom-4 right-4 z-[300]`)
          and above the mobile action bar, without covering the checkout button. */}
      <button
        type="button"
        onClick={() => setIsOpen(true)}
        aria-label="Tutoriales en video"
        title="Tutoriales en video"
        className="fixed bottom-20 right-4 z-[310] flex size-12 items-center justify-center rounded-full bg-[#0057FF] text-white shadow-lg shadow-blue-600/30 transition-transform active:scale-95 md:size-14"
      >
        <HiOutlineQuestionMarkCircle size={26} aria-hidden="true" />
      </button>

      <ModalWrapper isOpen={isOpen} onClose={close} zIndex={400}>
        <div className="flex max-h-[80vh] w-[min(52rem,calc(100vw-3rem))] flex-col">
          <header className="flex items-start justify-between gap-4 border-b border-slate-100 p-6">
            <div>
              <h2 className="text-lg font-black text-slate-900">Tutoriales</h2>
              <p className="text-sm text-slate-500">Videos de las operaciones del sistema</p>
            </div>
            <button
              type="button"
              onClick={close}
              aria-label="Cerrar tutoriales"
              className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-slate-100 text-slate-600 transition-colors hover:bg-slate-200"
            >
              <HiOutlineX size={20} aria-hidden="true" />
            </button>
          </header>

          <div className="flex-1 overflow-y-auto p-6">
            {selected ? (
              <div className="space-y-4">
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  className="text-sm font-bold text-[#0057FF]"
                >
                  ← Volver a la lista
                </button>
                <h3 className="text-base font-black text-slate-900">{selected.title}</h3>
                {embedUrl(selected) ? (
                  <div className="aspect-video w-full overflow-hidden rounded-3xl bg-slate-900">
                    <iframe
                      key={selected.id}
                      src={embedUrl(selected) ?? undefined}
                      title={selected.title}
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                      allowFullScreen
                      className="size-full"
                    />
                  </div>
                ) : (
                  <a
                    href={`https://www.youtube.com/watch?v=${encodeURIComponent(selected.videoId)}`}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex items-center rounded-2xl bg-slate-100 px-4 py-3 text-sm font-bold text-slate-700"
                  >
                    Abrir el video
                  </a>
                )}
                {selected.description ? (
                  <p className="text-sm leading-relaxed text-slate-600">{selected.description}</p>
                ) : null}
              </div>
            ) : (
              <div className="space-y-4">
                <label className="flex items-center gap-3 rounded-2xl bg-slate-100 px-4 py-3">
                  <HiOutlineSearch size={18} className="shrink-0 text-slate-500" aria-hidden="true" />
                  <input
                    type="search"
                    value={term}
                    onChange={(event) => setTerm(event.target.value)}
                    placeholder="Buscar por operación: cierre, arqueo, cobro…"
                    aria-label="Buscar tutorial"
                    className="w-full bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-500"
                  />
                </label>

                {isLoading ? (
                  <p className="py-6 text-center text-sm text-slate-500">Cargando tutoriales…</p>
                ) : isError ? (
                  <p className="py-6 text-center text-sm text-slate-500">
                    No se pudieron cargar los tutoriales. Probá de nuevo en un momento.
                  </p>
                ) : results.length === 0 ? (
                  <p className="py-6 text-center text-sm text-slate-500">
                    {tutorials.length === 0
                      ? "Todavía no hay tutoriales cargados."
                      : "Ningún tutorial coincide con la búsqueda."}
                  </p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {results.map((tutorial) => (
                      <li key={tutorial.id}>
                        <button
                          type="button"
                          onClick={() => setSelected(tutorial)}
                          className="flex w-full flex-col items-start gap-1 py-3 text-left transition-colors hover:bg-slate-50"
                        >
                          <span className="text-sm font-bold text-slate-900">{tutorial.title}</span>
                          {tutorial.description ? (
                            <span className="text-xs text-slate-500">{tutorial.description}</span>
                          ) : null}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      </ModalWrapper>
    </>
  );
}
