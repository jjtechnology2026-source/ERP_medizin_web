// Invariantes del merge master <- feat/pos-offline-desktop.
// Estatico y puro: no ejecuta red ni base.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("item1: login conserva A1 (loginBlock) y el plumbing de instaladores", () => {
  const form = read("modules/auth/index.tsx");
  assert.match(form, /loginBlock !== null/);
  assert.match(form, /data-code=\{loginBlock\.code\}/);
  assert.match(form, /LoginWrapper installerUrls=\{desktopUrls\}/);
  const page = read("app/(secciones)/(auth)/page.tsx");
  assert.match(page, /<LoginForm desktopUrls=\{desktopUrls\} \/>/);
  const hook = read("modules/auth/hooks/useLoginForm.ts");
  assert.match(hook, /loginBlock,/);
});

test("item2: client.ts guarda requiereNuevoLogin antes del refresh y conserva el snapshot offline", () => {
  const src = read("modules/core/api/client.ts");
  assert.match(src, /import \{ requiereNuevoLogin \} from "@\/modules\/core\/api\/session-scope"/);
  const guard = src.indexOf("if (requiereNuevoLogin(err))");
  const retry = src.indexOf("if (isAuthError && !req._retry)");
  assert.ok(guard > 0 && retry > guard, "el guard debe ir antes del reintento por refresh");
  for (const needle of ["resolveToken(", "refreshOnce(", "reloadSession(", "proxyBaseUrl(CAPABILITIES)", "offline === true"]) {
    assert.ok(src.includes(needle), `falta ${needle}`);
  }
});

test("item3: navbar monta el badge y el toast offline en la fila de acciones desktop", () => {
  const nav = read("components/ui/navbar/index.tsx");
  assert.match(nav, /<OfflineStatusBadge \/>/);
  assert.match(nav, /<OfflineSavedToast \/>/);
});

test("item4: FacturasTable acepta la paginacion y conserva los dialogos dynamic", () => {
  const t2 = read("modules/facturas/components/FacturasTable.tsx");
  for (const p of ["total: number", "hasMore: boolean", "isFetching: boolean", "page: number", "onPageChange: (page: number) => void"]) {
    assert.ok(t2.includes(p), `falta prop ${p}`);
  }
  assert.match(t2, /dynamic\(\(\) => import\("\.\/FacturaDetailDialog"\), \{ ssr: false \}\)/);
  assert.match(t2, /dynamic\(\(\) => import\("\.\/FacturaNotaCreditoDialog"\), \{ ssr: false \}\)/);
});

test("item5: package.json tiene los scripts de ambas lineas", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const s of ["test:cashea", "measure:bundle", "test:offline", "test:offline-installer", "desktop:config", "desktop:build"]) {
    assert.ok(pkg.scripts?.[s], `falta script ${s}`);
  }
});

test("item6: globals.css no duplica los keyframes del navbar", () => {
  const css = read("app/globals.css");
  for (const name of ["badge-pop", "dropdown-in"]) {
    const n = (css.match(new RegExp(`@keyframes ${name}\\b`, "g")) ?? []).length;
    assert.equal(n, 1, `@keyframes ${name} aparece ${n} veces`);
  }
});
