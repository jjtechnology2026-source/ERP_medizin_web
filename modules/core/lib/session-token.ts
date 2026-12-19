// Fuente única del token de sesión para las llamadas al API del ERP.
//
// Por qué existe: el interceptor de request hacía `await getSession()` en cada
// llamada. En next-auth v4 `getSession()` no memoiza nada: siempre es un `fetch`
// a `/api/auth/session` (`next-auth/react` → `fetchData("session", …)` →
// `fetch(url)`) más un `broadcast.post()` sobre el canal de sesión. Con el proxy
// de por medio, cada request real costaba: fetch de sesión + POST /api/proxy +
// llamada al backend.
//
// Solución: el snapshot de sesión que `SessionProvider` ya mantiene se publica
// acá en memoria (`session-token-sync.tsx`) y el interceptor lee de ahí.
//
// Invariantes:
// - `setSessionSnapshot` es el estado autoritativo: lo escribe quien observa la
//   sesión del provider cada vez que cambia, y también la lectura forzada
//   posterior a un refresh (`reloadSession`).
// - `resolveToken` no toca la red si ya hay snapshot; en arranque en frío (nadie
//   publicó todavía) comparte UNA sola lectura entre todos los requests
//   concurrentes, en vez de una por request.
// - `reloadSession` publica el token recién refrescado ANTES de que el caller
//   reintente: al reintentar, el interceptor de request vuelve a reponer
//   `Authorization` desde este snapshot, así que si quedara el token viejo el
//   401 se volvería un bucle.
// - Una lectura en vuelo NUNCA pisa un snapshot más nuevo (guarda de revisión).

export interface SessionSnapshot {
  accessToken?: string;
  refreshToken?: string;
  error?: string;
  user?: unknown;
  [key: string]: unknown;
}

export type SessionData = SessionSnapshot | null;

/** Lectura de sesión "de verdad" (un round trip). Sólo se usa sin snapshot. */
export type SessionFetcher = () => Promise<SessionData>;

interface InflightRead {
  /** Revisión vigente cuando arrancó la lectura. */
  revision: number;
  promise: Promise<SessionData>;
}

let snapshot: SessionData = null;
let known = false;
/** Crece con cada publicación: una lectura en vuelo no pisa algo más nuevo. */
let revision = 0;
/** Lectura compartida del arranque en frío (todavía nadie publicó sesión). */
let coldStart: InflightRead | null = null;
/** Lectura forzada compartida del post-refresh (los 401 concurrentes la esperan). */
let reload: InflightRead | null = null;
let refreshInFlight: Promise<void> | null = null;

function slotOf(slot: "coldStart" | "reload"): InflightRead | null {
  return slot === "coldStart" ? coldStart : reload;
}

function setSlot(slot: "coldStart" | "reload", value: InflightRead | null): void {
  if (slot === "coldStart") coldStart = value;
  else reload = value;
}

/** Publica un snapshot como estado autoritativo y descarta lecturas en vuelo. */
function publish(session: SessionData): SessionData {
  revision += 1;
  snapshot = session ? { ...session } : null;
  known = true;
  coldStart = null;
  reload = null;
  return snapshot;
}

/**
 * La sesión que devuelve el servidor justo después de un refresh, sin el flag
 * `error`: el interceptor de request trata `RefreshAccessTokenError` como "hay
 * que refrescar", así que un flag viejo en el reintento reentra en la rama de
 * refresh en vez de dejar pasar la request con el token nuevo.
 */
function freshForRetry(session: SessionData): SessionData {
  if (!session?.accessToken) return session;
  const next: SessionSnapshot = { ...session };
  delete next.error;
  return next;
}

function read(
  slot: "coldStart" | "reload",
  fetchSession: SessionFetcher,
): Promise<SessionData> {
  const current = revision;
  const existing = slotOf(slot);
  if (existing && existing.revision === current) return existing.promise;

  const promise = fetchSession().then(
    (session) => {
      // Si mientras la lectura estaba en vuelo alguien publicó algo más nuevo
      // (login, logout, otro refresh), esa versión manda.
      if (revision !== current) return snapshot;
      return publish(slot === "reload" ? freshForRetry(session) : session);
    },
    (error) => {
      const owner = slotOf(slot);
      if (owner && owner.revision === current) setSlot(slot, null);
      throw error;
    },
  );

  setSlot(slot, { revision: current, promise });
  return promise;
}

/** Publica la sesión que el provider acaba de entregar (autoritativo). */
export function setSessionSnapshot(session: SessionData): void {
  publish(session);
}

/** Snapshot actual sin tocar la red. Puede ser `null` si no hay sesión. */
export function getSessionSnapshot(): SessionData {
  return snapshot;
}

/**
 * Devuelve la sesión para armar el header `Authorization`.
 *
 * Con snapshot conocido no hay red. Sin snapshot (arranque en frío) `fetchSession`
 * se ejecuta una sola vez y todos los requests concurrentes comparten la promesa.
 */
export function resolveToken(fetchSession: SessionFetcher): Promise<SessionData> {
  if (known) return Promise.resolve(snapshot);
  return read("coldStart", fetchSession);
}

/**
 * Fuerza UNA lectura de sesión y la publica: la usa el flujo de refresh, donde el
 * token cambió en el servidor y el snapshot es viejo por definición. Los 401
 * concurrentes (encolados tras el mismo refresh) comparten la lectura.
 *
 * Debe esperarse ANTES de reintentar la request o de despachar la cola.
 */
export function reloadSession(fetchSession: SessionFetcher): Promise<SessionData> {
  return read("reload", fetchSession);
}

/**
 * Una sola sesión de refresh a la vez: los 401 concurrentes esperan la misma
 * promesa en vez de disparar N `signIn`. El lock se libera al asentarse.
 */
export function refreshOnce(refresh: () => Promise<void>): Promise<void> {
  if (refreshInFlight) return refreshInFlight;

  const promise: Promise<void> = Promise.resolve()
    .then(refresh)
    .finally(() => {
      if (refreshInFlight === promise) refreshInFlight = null;
    });

  refreshInFlight = promise;
  return promise;
}

/** Olvida todo el estado (tests). En producción la sesión llega por el provider. */
export function resetSessionSnapshot(): void {
  revision += 1;
  snapshot = null;
  known = false;
  coldStart = null;
  reload = null;
  refreshInFlight = null;
}
