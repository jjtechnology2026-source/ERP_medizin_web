"use client";

import { useEffect, useMemo, useRef, useState } from "react";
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

/** Where the button was left, so it stays there on the next screen. */
const POSITION_KEY = "tutorials-fab-position-v1";
/** Movement below this many pixels is a click, not a drag. */
const DRAG_THRESHOLD = 6;

type Position = { x: number; y: number };

function clampPosition(x: number, y: number, width: number, height: number): Position {
  const margin = 8;
  return {
    x: Math.min(Math.max(margin, x), Math.max(margin, window.innerWidth - width - margin)),
    y: Math.min(Math.max(margin, y), Math.max(margin, window.innerHeight - height - margin)),
  };
}

export default function TutorialsFab({ surface = "erp" }: { surface?: TutorialSurface }) {
  const [isOpen, setIsOpen] = useState(false);
  const [term, setTerm] = useState("");
  const [selected, setSelected] = useState<Tutorial | null>(null);
  const { tutorials, isLoading, isError } = useTutorials(surface);

  // `null` = default spot (bottom right). Once dragged, the button is pinned to
  // the position the cashier left it in, so it never covers the checkout button
  // on a screen where that matters.
  const [position, setPosition] = useState<Position | null>(null);
  const fabRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(POSITION_KEY);
      const el = fabRef.current;
      if (!raw || !el) return;
      const saved = JSON.parse(raw) as Position;
      const rect = el.getBoundingClientRect();
      setPosition(clampPosition(saved.x, saved.y, rect.width, rect.height));
    } catch {
      // Posición guardada ilegible: se queda en el rincón por defecto.
    }
  }, []);

  useEffect(() => {
    if (position) {
      try {
        localStorage.setItem(POSITION_KEY, JSON.stringify(position));
      } catch {
        // Sin almacenamiento (incógnito): la posición vale sólo para esta visita.
      }
    }
  }, [position]);

  useEffect(() => {
    function onResize() {
      const el = fabRef.current;
      if (!el) return;
      setPosition((current) =>
        current ? clampPosition(current.x, current.y, el.offsetWidth, el.offsetHeight) : current,
      );
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  function handlePointerDown(event: React.PointerEvent<HTMLButtonElement>) {
    const el = fabRef.current;
    if (!el || event.button !== 0) return;
    const rect = el.getBoundingClientRect();
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left,
      originY: rect.top,
      width: rect.width,
      height: rect.height,
      moved: false,
    };
    el.setPointerCapture(event.pointerId);
  }

  function handlePointerMove(event: React.PointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    drag.moved = true;
    setPosition(clampPosition(drag.originX + dx, drag.originY + dy, drag.width, drag.height));
  }

  function handlePointerUp(event: React.PointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    const el = fabRef.current;
    dragRef.current = null;
    if (el?.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId);
    if (!drag) return;
    // A click opens the panel; a drag only moves the button.
    if (!drag.moved) setIsOpen(true);
  }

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
      {/* Says what it does and can be dragged out of the way: a bare "?" is
          invisible to a cashier who has never opened it, and a fixed corner can
          cover the checkout button on a small screen. */}
      <button
        ref={fabRef}
        type="button"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
        aria-label="Tutoriales en video"
        title="Tutoriales en video — arrastralo si te tapa"
        style={{ touchAction: "none", ...(position ? { left: position.x, top: position.y, right: "auto", bottom: "auto" } : {}) }}
        className={`fixed z-[310] flex h-11 cursor-grab select-none items-center gap-2 rounded-full bg-[#0057FF] px-4 text-white shadow-lg shadow-blue-600/30 transition-shadow hover:shadow-xl active:cursor-grabbing ${
          position ? "" : "bottom-20 right-4"
        }`}
      >
        <HiOutlineQuestionMarkCircle size={20} aria-hidden="true" />
        <span className="text-sm font-bold">Tutoriales</span>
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
