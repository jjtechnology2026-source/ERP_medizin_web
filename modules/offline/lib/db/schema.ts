// Esquema versionado de la base local del POS offline (S7, S8 de
// `odd/tasks/pos-offline-desktop.md`). Es el esquema aprobado en
// `docs/planificacion-modo-offline-desktop.md` §5.1, con los nombres de columna
// exactos.
//
// DINERO: toda columna de dinero (`total`, `price`, `base_price`,
// `saldo_teorico_apertura`, `monto_original`, `monto_ves`) es INTEGER en unidades
// menores (centimos). Nunca coma flotante: un redondeo binario descuadra el
// arqueo. Las tasas de cambio (`rate`, `tasa`) NO son dinero: se guardan como
// TEXT decimal exacto, tal cual llegan del servidor, y se convierten con cuidado
// en la capa que las use.
//
// CANTIDAD: `order_item_local.qty` es INTEGER porque el POS de farmacia vende
// unidades enteras (`scan-to-cart` ya trabaja con cantidades enteras). Si algun
// dia hace falta venta fraccionada, entra como migracion nueva, no como columna
// REAL silenciosa.
//
// FECHAS: TEXT ISO-8601 en UTC (`created_at`, `synced_at`, `ttl_at`, ...). Se
// ordenan lexicograficamente y no arrastran zona horaria ambigua.
//
// REGLA DE ORO: una migracion ya publicada NUNCA se edita. Se agrega otra.

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const INITIAL_SCHEMA = `
-- Identidad de la terminal y licencia de turno.
CREATE TABLE terminal (
  id TEXT PRIMARY KEY,
  pharmacy_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  caja_id TEXT NOT NULL,
  fiscal_serie TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE session_lease (
  sesion_caja_id TEXT PRIMARY KEY,
  caja_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  pharmacy_id TEXT NOT NULL,
  serie_fiscal TEXT,
  opened_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  max_offline_hours INTEGER NOT NULL,
  signature TEXT NOT NULL,
  status TEXT NOT NULL,
  saldo_teorico_apertura INTEGER NOT NULL,
  server_time_seen TEXT NOT NULL
);

CREATE INDEX idx_session_lease_status ON session_lease(status);

CREATE TABLE agent_cache (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  permits_json TEXT NOT NULL,
  pin_hash TEXT,
  cached_at TEXT NOT NULL
);

-- Cache de catalogo e inventario con TTL explicito (§6.1).
CREATE TABLE product_cache (
  product_id TEXT NOT NULL,
  pharmacy_id TEXT NOT NULL,
  lote TEXT NOT NULL DEFAULT '',
  bar_code TEXT,
  name TEXT NOT NULL,
  price INTEGER NOT NULL,
  base_price INTEGER NOT NULL,
  stock_server INTEGER NOT NULL DEFAULT 0,
  stock_server_at TEXT,
  synced_at TEXT NOT NULL,
  ttl_at TEXT NOT NULL,
  PRIMARY KEY (product_id, lote)
);

CREATE INDEX idx_product_cache_bar_code ON product_cache(bar_code);
CREATE INDEX idx_product_cache_pharmacy ON product_cache(pharmacy_id);
CREATE INDEX idx_product_cache_ttl ON product_cache(ttl_at);

-- Movimientos de stock locales que aun no volvieron al backend.
CREATE TABLE stock_movement_local (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  lote TEXT NOT NULL DEFAULT '',
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  order_id TEXT,
  created_at TEXT NOT NULL,
  synced_at TEXT
);

CREATE INDEX idx_stock_movement_local_product ON stock_movement_local(product_id, lote);
CREATE INDEX idx_stock_movement_local_order ON stock_movement_local(order_id);

-- Ventas locales. id es ORD-<ULID>: tambien la clave de idempotencia (§7.2).
CREATE TABLE order_local (
  id TEXT PRIMARY KEY,
  sesion_caja_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  total INTEGER NOT NULL,
  currency TEXT NOT NULL,
  rate TEXT NOT NULL,
  fiscal_numero_control TEXT,
  fiscal_serie TEXT,
  device_time TEXT NOT NULL,
  server_time TEXT,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_order_local_sesion ON order_local(sesion_caja_id, status);
CREATE INDEX idx_order_local_status ON order_local(status);

-- Copia plana de las lineas para reportes locales sin deserializar el payload.
-- lote es NOT NULL DEFAULT '' porque en SQLite una PRIMARY KEY con NULL admite
-- duplicados, y aqui no queremos dos lineas identicas del mismo producto.
CREATE TABLE order_item_local (
  order_id TEXT NOT NULL REFERENCES order_local(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL,
  lote TEXT NOT NULL DEFAULT '',
  qty INTEGER NOT NULL,
  price INTEGER NOT NULL,
  total INTEGER NOT NULL,
  PRIMARY KEY (order_id, product_id, lote)
);

CREATE INDEX idx_order_item_local_product ON order_item_local(product_id);

-- Libro de caja del turno: base del arqueo (§11).
CREATE TABLE cash_movement_local (
  id TEXT PRIMARY KEY,
  sesion_caja_id TEXT NOT NULL,
  order_id TEXT,
  tipo TEXT NOT NULL,
  metodo TEXT NOT NULL,
  moneda TEXT NOT NULL,
  monto_original INTEGER NOT NULL,
  monto_ves INTEGER NOT NULL,
  tasa TEXT NOT NULL,
  device_time TEXT NOT NULL,
  synced_at TEXT
);

CREATE INDEX idx_cash_movement_local_sesion ON cash_movement_local(sesion_caja_id, metodo, moneda);

CREATE TABLE arqueo_local (
  sesion_caja_id TEXT PRIMARY KEY,
  conteo_fisico_json TEXT NOT NULL,
  diferencia_json TEXT,
  created_at TEXT NOT NULL,
  synced_at TEXT
);

-- Cola FIFO de operaciones pendientes de sincronizar (§7.1).
CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  entity_id TEXT,
  payload_json TEXT NOT NULL,
  depends_on INTEGER,
  idempotency_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_outbox_state ON outbox(state, next_attempt_at, seq);
CREATE INDEX idx_outbox_entity ON outbox(entity_id);
CREATE INDEX idx_outbox_depends_on ON outbox(depends_on);

-- Respuestas ya aplicadas: evita aplicar dos veces el mismo resultado.
CREATE TABLE inbox_sync (
  idempotency_key TEXT PRIMARY KEY,
  response_json TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE sync_log (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  phase TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_excerpt TEXT,
  outcome TEXT NOT NULL,
  error TEXT
);

CREATE INDEX idx_sync_log_at ON sync_log(at);

-- Cola de impresion local: el comprobante fisico es la ultima copia de la venta.
CREATE TABLE print_jobs_local (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  destination TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  printed_at TEXT
);

CREATE INDEX idx_print_jobs_local_pendientes ON print_jobs_local(printed_at);

-- Metadatos de la base: schema_version, TTL, flags, last_full_sync.
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export const MIGRATIONS: ReadonlyArray<Migration> = [
  {
    version: 1,
    name: "esquema-inicial",
    sql: INITIAL_SCHEMA,
  },
  {
    version: 2,
    name: "conteo-lotes",
    // Marca de cuando se conto fisicamente un lote con stock negativo. Sin esto
    // el cierre no puede exigir el conteo (§6.3, S11).
    sql: "ALTER TABLE product_cache ADD COLUMN counted_at TEXT;",
  },
  {
    version: 3,
    name: "intentos-pin",
    // Auditoria de intentos de PIN y estado de bloqueo por agente (S18 / H5).
    // Cada fila es un intento: el bloqueo de 5 minutos vive aca y sobrevive a
    // reiniciar la aplicacion.
    sql: `
CREATE TABLE pin_attempt (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  at TEXT NOT NULL,
  result TEXT NOT NULL,
  failed_streak INTEGER NOT NULL,
  locked_until TEXT
);

CREATE INDEX idx_pin_attempt_agent ON pin_attempt(agent_id, id);
`,
  },
  {
    version: 4,
    name: "controlados-y-negativos",
    // S23/D7: el listado de inventario del backend expone `controlled`; se
    // conserva por lote para bloquear controlados sin stock antes de cobrar.
    // `negative_stock` marca las ventas que entraron con stock efectivo <= 0
    // para contar el tope anti abuso del turno (R12).
    sql: `
ALTER TABLE product_cache ADD COLUMN controlled INTEGER;
ALTER TABLE order_local ADD COLUMN negative_stock INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 5,
    name: "intencion-venta",
    // S26/B2: intencion de venta escrita ANTES de imprimir el ticket. Si el
    // proceso muere entre imprimir y persistir, la fila queda viva y al arrancar
    // la terminal bloquea ventas nuevas hasta reconciliar el comprobante
    // (enlazarlo a la venta guardada o descartarlo con un motivo auditado).
    // Mientras exista una intencion sin resolver no se cobra otra venta, asi que
    // la tabla tiene a lo sumo una fila viva por terminal.
    sql: `
CREATE TABLE sale_intent (
  order_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 6,
    name: "reloj-y-terminal",
    // S27/H1: cada chequeo local del lease anota la hora mas alta vista y avanza
    // un contador monotono; si el reloj del equipo se atrasa respecto de esa
    // marca, el turno falla cerrado. `terminal_id` ata el lease a la terminal que
    // lo emitio.
    // S27/H2: `hostname` ata la identidad local de la terminal a la maquina que
    // la registro (una base copiada a otra PC no verifica el lease).
    sql: `
ALTER TABLE session_lease ADD COLUMN terminal_id TEXT NOT NULL DEFAULT '';
ALTER TABLE session_lease ADD COLUMN highest_time_seen TEXT NOT NULL DEFAULT '';
ALTER TABLE session_lease ADD COLUMN clock_checks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE terminal ADD COLUMN hostname TEXT NOT NULL DEFAULT '';
`,
  },
  {
    version: 7,
    name: "auditoria-catalogo",
    // E5: el ERP importo precios y stock mientras el POS estaba offline. Al
    // refrescar el catalogo tras reconectar se guarda la diferencia contra el
    // cache local (producto, lote, precio y stock de cada lado y fecha) para que
    // el cajero o el supervisor lo vean. Las ventas ya cobradas no se tocan.
    sql: `
CREATE TABLE catalog_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL,
  lote TEXT NOT NULL DEFAULT '',
  local_price INTEGER NOT NULL,
  local_stock INTEGER NOT NULL,
  server_price INTEGER NOT NULL,
  server_stock INTEGER NOT NULL,
  detected_at TEXT NOT NULL
);

CREATE INDEX idx_catalog_audit_detected ON catalog_audit(detected_at);
CREATE INDEX idx_catalog_audit_product ON catalog_audit(product_id, lote);
`,
  },
  {
    version: 8,
    name: "vencimiento-lote",
    // E6: el listado del backend expone el vencimiento del lote (`vencimiento`,
    // "YYYY-MM-DD"). Se guarda por producto/lote en el cache — NULL cuando el lote
    // no lo tiene, "sin dato" nunca es una fecha — para detectar el lote vencido
    // con la fecha LOCAL del equipo en el momento de la venta.
    // `order_local.expired_lot` es la bandera de incidente sanitario: la venta se
    // aplica y se cobra igual, pero queda marcada (no es un log silencioso).
    sql: `
ALTER TABLE product_cache ADD COLUMN vencimiento TEXT;
ALTER TABLE order_local ADD COLUMN expired_lot INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 9,
    name: "bloqueo-pin-monotono",
    // H5/S18: el bloqueo de PIN se mide tambien con el uptime monotono del
    // sistema (inmune a adelantar el reloj de pared), para que un salto de hora
    // no venza los 5 minutos de bloqueo ni permita fuerza bruta.
    sql: "ALTER TABLE pin_attempt ADD COLUMN locked_uptime_ms INTEGER;",
  },
  {
    version: 10,
    name: "vat-catalogo",
    // Los modos pos80/simple/digital arman el comprobante y el reporte con la
    // alícuota de cada producto. Sin IVA en el cache local, todo lo vendido sin
    // red salía exento al sincronizar.
    sql: "ALTER TABLE product_cache ADD COLUMN vat INTEGER NOT NULL DEFAULT 0;",
  },
  {
    version: 11,
    name: "apertura-lease-usd",
    // El lease firmado trae el fondo de apertura en VES y USD; el saldo teórico
    // del cierre offline arranca con ese monto en vez de asumir cero.
    sql: "ALTER TABLE session_lease ADD COLUMN saldo_teorico_apertura_usd REAL NOT NULL DEFAULT 0;",
  },
];
