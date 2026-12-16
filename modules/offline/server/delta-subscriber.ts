// Suscriptor de los deltas de inventario por MQTT (S5 / casos E3, E4 de
// `odd/tasks/pos-offline-desktop.md`).
//
// Es notificacion, no escritura: el backend sigue siendo el unico que mueve
// stock. Si el broker no esta configurado o se cae, la caja no se entera: el
// cache se refresca igual por HTTP en el proximo topado (E4).

import type { SqlDriver } from "../lib/db/driver.ts";
import { applyInventoryDelta, parseInventoryDelta } from "./inventory-delta.ts";

const DEFAULT_TOPIC_PREFIX = "inventory/delta";

export interface DeltaSubscriberConfig {
  url: string;
  username?: string;
  password?: string;
  pharmacyId: string;
  topicPrefix?: string;
}

/** Lo minimo que se usa de un cliente MQTT; permite probar sin broker. */
export interface DeltaClientLike {
  on(event: string, handler: (...args: unknown[]) => void): unknown;
  subscribe(topic: string): unknown;
  end(force?: boolean): unknown;
}

export interface DeltaSubscriber {
  topic: string;
  stop(): void;
  /** `true` solo mientras el cliente MQTT reporta conexion activa. */
  isConnected(): boolean;
}

/**
 * Conecta un cliente ya creado con el cache local. Separado para poder probar la
 * logica sin levantar un broker.
 */
export function attachDeltaSubscriber(
  driver: SqlDriver,
  client: DeltaClientLike,
  config: DeltaSubscriberConfig,
): DeltaSubscriber {
  const topic = `${config.topicPrefix ?? DEFAULT_TOPIC_PREFIX}/${config.pharmacyId}`;
  let connected = false;

  client.on("connect", () => {
    connected = true;
  });
  client.on("offline", () => {
    connected = false;
  });
  client.on("close", () => {
    connected = false;
  });

  client.on("message", (...args: unknown[]) => {
    try {
      const payload = args[1];
      const raw: unknown = JSON.parse(String(payload));
      const delta = parseInventoryDelta(raw);

      if (delta !== null) applyInventoryDelta(driver, delta);
    } catch {
      // Un mensaje que no se entiende se descarta: el refresco HTTP lo corrige.
    }
  });

  // Un error del broker no puede tumbar la caja (E4).
  client.on("error", () => {
    connected = false;
  });

  try {
    client.subscribe(topic);
  } catch {
    // Si no se pudo suscribir, la caja sigue funcionando por HTTP.
  }

  return {
    topic,
    isConnected: () => connected,
    stop: () => {
      connected = false;
      try {
        client.end(true);
      } catch {
        // Cerrar un cliente ya caido no es un problema.
      }
    },
  };
}

/**
 * Abre el cliente MQTT real y lo engancha al cache. `mqtt` se importa dinamico
 * para que el bundle web no lo cargue nunca (G4).
 */
export async function startDeltaSubscriber(
  driver: SqlDriver,
  config: DeltaSubscriberConfig,
): Promise<DeltaSubscriber> {
  const { connect } = await import("mqtt");

  const client = connect(config.url, {
    username: config.username,
    password: config.password,
    reconnectPeriod: 5_000,
    clientId: `pos-${config.pharmacyId}-${Math.random().toString(16).slice(2, 8)}`,
  }) as unknown as DeltaClientLike;

  return attachDeltaSubscriber(driver, client, config);
}

let current: DeltaSubscriber | null = null;
let currentPharmacyId: string | null = null;

/**
 * Arranca el suscriptor una sola vez por farmacia. Sin `MQTT_URL` no hace nada:
 * la terminal funciona igual y el cache se refresca por HTTP. Si la terminal
 * abre turno en otra farmacia, corta el suscriptor anterior y se suscribe al
 * topico nuevo.
 */
export async function ensureDeltaSubscriber(
  driver: SqlDriver,
  pharmacyId: string,
  starter: (driver: SqlDriver, config: DeltaSubscriberConfig) => Promise<DeltaSubscriber> = startDeltaSubscriber,
): Promise<boolean> {
  const farmacia = typeof pharmacyId === "string" ? pharmacyId.trim() : "";

  if (current !== null) {
    if (farmacia !== "" && currentPharmacyId === farmacia) return true;
    stopDeltaSubscriber();
  }

  if (farmacia === "") return false;

  const url = process.env.MQTT_URL;

  if (!url) return false;

  try {
    current = await starter(driver, {
      url,
      username: process.env.MQTT_USERNAME,
      password: process.env.MQTT_PASSWORD,
      pharmacyId: farmacia,
    });
    currentPharmacyId = farmacia;

    return true;
  } catch {
    // Broker mal configurado o inalcanzable: no es un error de caja.
    current = null;
    currentPharmacyId = null;
    return false;
  }
}

export function stopDeltaSubscriber(): void {
  current?.stop();
  current = null;
  currentPharmacyId = null;
}

/** ¿El suscriptor MQTT de esta terminal esta conectado ahora mismo? (E4) */
export function isDeltaSubscriberConnected(): boolean {
  return current?.isConnected() === true;
}
