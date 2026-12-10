/**
 * El interceptor del API ya no paga un round trip de sesión por request.
 *
 * Regresión que cubre: `modules/core/api/client.ts` hacía `await getSession()`
 * en cada llamada (y otra vez después de cada refresh). En next-auth v4 eso es
 * siempre un `fetch('/api/auth/session')`, así que cada request real costaba
 * fetch de sesión + POST /api/proxy + backend, y los 401 concurrentes hacían N
 * lecturas de sesión además de N intentos de refresh.
 *
 * Lo que se fija acá:
 * 1. Con el snapshot publicado por el provider, dos requests seguidas resuelven
 *    el token sin volver a pedir sesión.
 * 2. En arranque en frío, todos los requests concurrentes comparten una lectura.
 * 3. Una lectura en vuelo no pisa un token más nuevo.
 * 4. Tras un refresh el snapshot ya tiene el token nuevo (y sin el flag `error`)
 *    antes de que se reintente o se despache la cola de 401.
 *
 * Run: node --experimental-strip-types --test test/session-token.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  getSessionSnapshot,
  refreshOnce,
  reloadSession,
  resetSessionSnapshot,
  resolveToken,
  setSessionSnapshot,
} from "../modules/core/lib/session-token.ts";

/** Fetcher con contador, para probar que NO hay red cuando hay snapshot. */
function countingFetcher(session) {
  const state = { calls: 0 };
  const fetchSession = async () => {
    state.calls += 1;
    return session;
  };
  return { state, fetchSession };
}

test("dos requests seguidas resuelven el token sin volver a pedir sesión", async () => {
  resetSessionSnapshot();
  setSessionSnapshot({ accessToken: "tok-1", refreshToken: "ref-1" });
  const { state, fetchSession } = countingFetcher({ accessToken: "tok-1" });

  const first = await resolveToken(fetchSession);
  const second = await resolveToken(fetchSession);

  assert.equal(first?.accessToken, "tok-1");
  assert.equal(second?.accessToken, "tok-1");
  assert.equal(state.calls, 0, "no debe pedir /api/auth/session con snapshot conocido");
});

test("arranque en frío comparte una sola lectura entre requests concurrentes", async () => {
  resetSessionSnapshot();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const state = { calls: 0 };
  const fetchSession = async () => {
    state.calls += 1;
    await gate;
    return { accessToken: "tok-cold" };
  };

  const pending = [resolveToken(fetchSession), resolveToken(fetchSession), resolveToken(fetchSession)];
  assert.equal(state.calls, 1, "una sola lectura aunque haya tres requests en vuelo");
  release();
  const results = await Promise.all(pending);

  assert.equal(state.calls, 1);
  for (const session of results) assert.equal(session?.accessToken, "tok-cold");

  // Y una vez conocida la sesión, no se vuelve a pedir.
  await resolveToken(fetchSession);
  assert.equal(state.calls, 1);
});

test("una lectura en vuelo no pisa un token más nuevo", async () => {
  resetSessionSnapshot();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const fetchSession = async () => {
    await gate;
    return { accessToken: "tok-viejo" };
  };

  const pending = resolveToken(fetchSession);
  // Mientras la lectura está en vuelo, el provider publica el token vigente.
  setSessionSnapshot({ accessToken: "tok-nuevo" });
  release();

  const resolved = await pending;
  assert.equal(resolved?.accessToken, "tok-nuevo");
  assert.equal(getSessionSnapshot()?.accessToken, "tok-nuevo");
});

test("la lectura forzada del post-refresh tampoco pisa un token más nuevo", async () => {
  resetSessionSnapshot();
  setSessionSnapshot({ accessToken: "tok-1", refreshToken: "ref-1" });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const fetchSession = async () => {
    await gate;
    return { accessToken: "tok-2" };
  };

  const pending = reloadSession(fetchSession);
  setSessionSnapshot({ accessToken: "tok-3", refreshToken: "ref-3" });
  release();

  const resolved = await pending;
  assert.equal(resolved?.accessToken, "tok-3");
  assert.equal(getSessionSnapshot()?.accessToken, "tok-3");
});

test("tras el refresh el snapshot tiene el token nuevo antes de reintentar", async () => {
  resetSessionSnapshot();
  // "Servidor": la cookie de sesión que el refresh de next-auth rota.
  const server = { accessToken: "tok-viejo", refreshToken: "ref-1" };
  const state = { sessionReads: 0, refreshes: 0 };
  const fetchSession = async () => {
    state.sessionReads += 1;
    return { ...server };
  };

  setSessionSnapshot({ ...server });
  assert.equal((await resolveToken(fetchSession)).accessToken, "tok-viejo");
  assert.equal(state.sessionReads, 0);

  // El token viejo ya no sirve: el backend rota el par en el refresh.
  const refresh = async () => {
    state.refreshes += 1;
    server.accessToken = "tok-nuevo";
    server.refreshToken = "ref-2";
  };

  // Dos 401 concurrentes: comparten refresh y comparten la lectura de sesión.
  const retried = await Promise.all([
    refreshOnce(refresh).then(() => reloadSession(fetchSession)),
    refreshOnce(refresh).then(() => reloadSession(fetchSession)),
  ]);

  assert.equal(state.refreshes, 1, "un solo refresh para los dos 401");
  assert.equal(state.sessionReads, 1, "una sola lectura de sesión, no una por request");
  for (const session of retried) assert.equal(session?.accessToken, "tok-nuevo");

  // El reintento pasa por el interceptor de request: lee el snapshot nuevo, sin red.
  assert.equal(getSessionSnapshot()?.accessToken, "tok-nuevo");
  assert.equal(getSessionSnapshot()?.refreshToken, "ref-2");
  assert.equal((await resolveToken(fetchSession)).accessToken, "tok-nuevo");
  assert.equal(state.sessionReads, 1);
});

test("el snapshot publicado tras el refresh no arrastra el flag de error", async () => {
  resetSessionSnapshot();
  setSessionSnapshot({
    accessToken: "tok-viejo",
    refreshToken: "ref-1",
    error: "RefreshAccessTokenError",
  });
  const fetchSession = async () => ({
    accessToken: "tok-nuevo",
    refreshToken: "ref-2",
    error: "RefreshAccessTokenError",
  });

  const refreshed = await reloadSession(fetchSession);

  assert.equal(refreshed?.accessToken, "tok-nuevo");
  assert.equal(refreshed?.error, undefined, "un flag viejo reentra en la rama de refresh");
  assert.equal(getSessionSnapshot()?.error, undefined);
});

test("refreshOnce no dispara dos refreshes concurrentes y libera el lock", async () => {
  resetSessionSnapshot();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const state = { runs: 0 };
  const refresh = async () => {
    state.runs += 1;
    await gate;
  };

  const first = refreshOnce(refresh);
  const second = refreshOnce(refresh);
  assert.equal(first, second, "los 401 concurrentes esperan la misma promesa");
  release();
  await Promise.all([first, second]);
  assert.equal(state.runs, 1);

  // Tras asentarse, un refresh nuevo sí corre.
  await refreshOnce(async () => {
    state.runs += 1;
  });
  assert.equal(state.runs, 2);
});
