import test from "node:test";
import assert from "node:assert/strict";

import http from "node:http";

import { createAxiosForwarder } from "./forward.ts";

// Salida HTTP del POS offline (S1, S2 / casos A8, A9, A10 de
// `odd/tasks/pos-offline-desktop.md`).
//
// La regla que se prueba es la de §3, y es la que decide si una venta se guarda
// local o se propaga: un 4xx/5xx del backend NO es "offline". Solo un fallo de
// transporte (red caida, timeout) lo es.
//
// El servidor de prueba es un `node:http` en 127.0.0.1 con puerto efimero: no hay
// red externa ni estado compartido, y se cierra al terminar.

async function servidorDePrueba(t) {
  const server = http.createServer((req, res) => {
    if (req.url === "/slow") {
      // Nunca contesta: es el caso del backend que no responde (timeout).
      return;
    }

    let cuerpo = "";
    req.on("data", (trozo) => {
      cuerpo += trozo;
    });
    req.on("end", () => {
      if (req.url === "/caido") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, message: "backend caido" }));
        return;
      }

      if (req.url === "/no-autorizado") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, message: "token vencido" }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, method: req.method, cuerpo: cuerpo === "" ? null : JSON.parse(cuerpo) }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );

  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

test("un 200 del backend pasa con su cuerpo", async (t) => {
  const base = await servidorDePrueba(t);
  const forwarder = createAxiosForwarder(base);

  const res = await forwarder.forward({
    url: "/admin/Orders/insertorder",
    method: "POST",
    data: { id: "ORD-0001" },
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true, method: "POST", cuerpo: { id: "ORD-0001" } });
});

// §3/A8: 503 es una RESPUESTA, no un modo offline. El que llama decide con el
// status (el motor de sync reintenta, la caja no se declara "sin conexion").
test("un 5xx del backend es una respuesta, no un fallo de red (A8, §3)", async (t) => {
  const base = await servidorDePrueba(t);

  const res = await createAxiosForwarder(base).forward({ url: "/caido", method: "GET" });

  assert.equal(res.ok, true);
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { success: false, message: "backend caido" });
});

// A9: un 401 tampoco es offline. Se propaga para que el POS intente refresh y, si
// falla, pida login.
test("un 401 del backend es una respuesta, no un fallo de red (A9)", async (t) => {
  const base = await servidorDePrueba(t);

  const res = await createAxiosForwarder(base).forward({ url: "/no-autorizado", method: "GET" });

  assert.equal(res.ok, true);
  assert.equal(res.status, 401);
});

// §3: si el backend no contesta en el tiempo corto, es `timeout` y la venta puede
// seguir local. El cajero no espera 30 s.
test("un backend que no contesta es timeout (§3)", async (t) => {
  const base = await servidorDePrueba(t);

  const res = await createAxiosForwarder(base, { timeoutMs: 150 }).forward({
    url: "/slow",
    method: "POST",
    data: { id: "ORD-0001" },
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, "timeout");
});

test("un backend inalcanzable es network (§3)", async (t) => {
  // Se toma un puerto efimero y se libera: nadie escucha ahi.
  const temporal = http.createServer();
  await new Promise((resolve) => temporal.listen(0, "127.0.0.1", resolve));
  const { port } = temporal.address();
  await new Promise((resolve) => temporal.close(resolve));

  const res = await createAxiosForwarder(`http://127.0.0.1:${port}`, { timeoutMs: 500 }).forward({
    url: "/Rate",
    method: "GET",
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, "network");
});

// Sin destino no hay a donde reenviar: es un error de configuracion, no un
// "sin conexion" que esconda la variable de entorno que falta.
test("sin URL del API el forwarder no se construye", () => {
  assert.throws(() => createAxiosForwarder(""), /NEXT_PUBLIC_API_URL/);
  assert.throws(() => createAxiosForwarder("   "), /NEXT_PUBLIC_API_URL/);
});
