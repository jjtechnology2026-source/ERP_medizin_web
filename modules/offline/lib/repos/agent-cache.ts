// Agente cacheado del turno (S3 / casos A1, C6, H4, H5 de
// `odd/tasks/pos-offline-desktop.md`).
//
// El login exige red (§8): al abrir turno con internet se cachea el agente y sus
// permisos offline. Sin red, el POS trabaja con esta copia y con el PIN local
// (`pin_hash`, verificado por T13) para las acciones sensibles.
//
// Los permisos se guardan como JSON tal cual los manda el backend. Si el JSON no
// se puede leer, `loadPermits` devuelve lista vacia: un permiso ilegible NUNCA se
// interpreta como permiso concedido.

import type { SqlDriver } from "../db/driver.ts";

export interface CachedAgent {
  id: string;
  name: string;
  role: string;
  permits: string[];
  pinHash: string | null;
  cachedAt: string;
}

export interface AgentCacheInput {
  id: string;
  name: string;
  role: string;
  /** Whitelist de permisos offline emitida por el backend. */
  permits: readonly string[];
  pinHash?: string | null;
  cachedAt?: string;
}

const SELECT_COLUMNS = `
  id,
  name,
  role,
  permits_json AS permitsJson,
  pin_hash AS pinHash,
  cached_at AS cachedAt
`;

interface AgentRow {
  id: string;
  name: string;
  role: string;
  permitsJson: string;
  pinHash: string | null;
  cachedAt: string;
}

/** Guarda (o reemplaza) el agente cacheado. */
export function saveAgent(driver: SqlDriver, agent: AgentCacheInput): void {
  driver.run(
    `INSERT INTO agent_cache (id, name, role, permits_json, pin_hash, cached_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       role = excluded.role,
       permits_json = excluded.permits_json,
       pin_hash = excluded.pin_hash,
       cached_at = excluded.cached_at`,
    [
      agent.id,
      agent.name,
      agent.role,
      JSON.stringify([...agent.permits]),
      agent.pinHash ?? null,
      agent.cachedAt ?? new Date().toISOString(),
    ],
  );
}

/**
 * Lee un agente cacheado. Sin `agentId` devuelve el cacheado mas recientemente
 * (el agente logueado para el turno en curso).
 */
export function loadAgent(driver: SqlDriver, agentId?: string): CachedAgent | null {
  const row =
    agentId === undefined
      ? driver.get<AgentRow>(
          `SELECT ${SELECT_COLUMNS} FROM agent_cache ORDER BY cached_at DESC, id DESC LIMIT 1`,
        )
      : driver.get<AgentRow>(`SELECT ${SELECT_COLUMNS} FROM agent_cache WHERE id = ?`, [agentId]);

  if (row === undefined) {
    return null;
  }

  return {
    id: row.id,
    name: row.name,
    role: row.role,
    permits: parsePermits(row.permitsJson),
    pinHash: row.pinHash,
    cachedAt: row.cachedAt,
  };
}

/**
 * Permisos offline del agente. Un agente desconocido o con el JSON roto no tiene
 * permisos: el gate falla cerrado (H4).
 */
export function loadPermits(driver: SqlDriver, agentId?: string): string[] {
  const agent = loadAgent(driver, agentId);
  return agent === null ? [] : agent.permits;
}

function parsePermits(raw: string): string[] {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  return parsed.filter((permit): permit is string => typeof permit === "string");
}
