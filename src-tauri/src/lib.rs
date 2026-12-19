// Shell de escritorio de Mara POS (T11 de `odd/tasks/pos-offline-desktop.md`).
//
// Arquitectura (§4.1 de `docs/planificacion-modo-offline-desktop.md`): Tauri
// arranca el sidecar Next standalone (`<resources>/sidecar/server.js`) en un
// puerto libre de loopback, espera a que responda HTTP, carga el WebView en
// `http://127.0.0.1:<puerto>` y mata al hijo al salir.
//
// Por que `std::process::Command` y no `tauri-plugin-shell`: el sidecar no se
// lanza desde el WebView ni recibe argumentos del WebView; lo arranca y lo
// mata Rust. Con `Command` no hace falta exponer `shell:execute` en las
// capabilities, el unico consumidor del proceso es este archivo, y el contrato
// de entorno (puerto, DB, build target) queda en un solo lugar auditable.
//
// La base local vive en `app_data_dir()` (en Windows
// `%APPDATA%\com.mara.pos\pos.db`), fuera del bundle: sobrevive updates y
// reinstalaciones (F3/F4 de la spec). Rust la exporta como `OFFLINE_DB_PATH`
// al hijo; el sidecar nunca lee un `.env` del repo.
//
// CSP: `app.security.csp` queda en `null` (igual que el proyecto restaurante).
// El WebView carga un origen HTTP local servido por Next; una CSP estricta
// tendria que enumerar los scripts inline de Next, WebSockets de HMR y las
// llamadas a la LAN/fiscal, y romperia el POS sin ganancia real mientras el
// unico origen cargado sea el sidecar local. Endurecerla es deuda explicita:
// ver `docs/desktop-build.md`.
//
// S28 (T31) — ACTUALIZACIONES Y ANCLA DEL LEASE:
// - El shell expone `update_check` / `update_gate` / `update_install`. Antes de
//   instalar se pide por loopback al sidecar el portero de actualizacion
//   (`/api/offline` con la ruta local `/offline/update-gate`): turno abierto o
//   cola con pendientes difieren la instalacion (F1). Si el updater no responde
//   el estado es `unreachable`, nunca "al dia" (F5); la maquina de estados vive
//   en `modules/offline/lib/update-state.ts`.
// - El ancla de confianza de la clave publica del lease se exporta al sidecar
//   (`MARA_POS_LEASE_PUBKEY`) y se escribe `lease-pubkey.txt` junto a `pos.db`
//   cuando esta configurada en el build (`option_env!("MARA_POS_LEASE_PUBKEY")`)
//   o en el entorno del lanzador. Sin ancla configurada NO se inventa una: el
//   sidecar cae a la copia editable de la base (estado degradado) y queda anotado
//   en `sidecar.log`.
// - La version de la app viaja al sidecar como `MARA_POS_APP_VERSION` (el
//   `productVersion` de `tauri.conf.json`) para comparar contra el
//   `min_app_version` firmado en el lease (F6).

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_updater::UpdaterExt;

/// Espera maxima a que el sidecar conteste el primer HTTP. El primer arranque
/// en frio de Next standalone puede tardar varios segundos en un disco lento.
const SIDECAR_BOOT_TIMEOUT: Duration = Duration::from_secs(45);
const PROBE_INTERVAL: Duration = Duration::from_millis(200);
const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_millis(300);
const PROBE_IO_TIMEOUT: Duration = Duration::from_millis(500);

/// Ruta del sidecar donde se postean las rutas locales reservadas.
const SIDECAR_API_PATH: &str = "/api/offline";
/// Ruta local reservada que contesta si la terminal puede actualizarse (F1).
const UPDATE_GATE_PATH: &str = "/offline/update-gate";

/// Variable de entorno con la clave publica ed25519 del lease (la lee el sidecar).
const LEASE_PUBKEY_ENV: &str = "MARA_POS_LEASE_PUBKEY";
/// Archivo del ancla de confianza junto a la base local (`pos.db`).
const LEASE_PUBKEY_FILE: &str = "lease-pubkey.txt";
/// Variable con la version de la app para el `min_app_version` del lease (F6).
const APP_VERSION_ENV: &str = "MARA_POS_APP_VERSION";

/// Ancla del lease fijada al compilar (mismo patron que la pubkey del updater:
/// se exporta `MARA_POS_LEASE_PUBKEY` antes del build).
const BUILD_LEASE_PUBKEY: Option<&str> = option_env!("MARA_POS_LEASE_PUBKEY");

/// Handle del proceso sidecar. Se guarda para matarlo en `RunEvent::Exit`.
struct SidecarState(Mutex<Option<Child>>);

/// Puerto de loopback del sidecar: lo usan los comandos del updater para
/// preguntarle el portero de actualizacion.
struct SidecarPort(u16);

/// Reserva un puerto libre de loopback y lo libera para que lo tome el sidecar.
/// Existe una ventana minima entre soltar el puerto y que Node haga `listen`;
/// en una terminal de caja es aceptable y evita fijar un puerto que choque con
/// otra instancia.
fn free_loopback_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    Ok(port)
}

/// Carpeta del sidecar dentro del bundle (`bundle.resources` copia `sidecar/`
/// preservando la ruta relativa). En desarrollo, si todavia no se corrio
/// `scripts/build-desktop.sh`, cae a `src-tauri/sidecar` del repo.
fn sidecar_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(resources) = app.path().resource_dir() {
        let bundled = resources.join("sidecar");
        if bundled.join("server.js").is_file() {
            return Ok(bundled);
        }
    }

    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("sidecar");
    if dev.join("server.js").is_file() {
        return Ok(dev);
    }

    Err(
        "no se encontro sidecar/server.js en los recursos de la app ni en src-tauri/sidecar. \
         Corre `scripts/build-desktop.sh` para generar el sidecar."
            .to_string(),
    )
}

/// Node para lanzar el sidecar: `MARA_POS_NODE` explicito, el `node.exe` que el
/// instalador empaqueta junto al sidecar (lo normal en produccion) o `node` del
/// PATH como ultimo recurso.
fn node_program(sidecar_dir: &Path) -> String {
    if let Ok(explicit) = std::env::var("MARA_POS_NODE") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    let bundled_name = if cfg!(windows) { "node.exe" } else { "node" };
    let bundled = sidecar_dir.join(bundled_name);
    if bundled.is_file() {
        return bundled.to_string_lossy().into_owned();
    }

    "node".to_string()
}

/// Ruta de la base local en el directorio de datos de la app (Windows:
/// `%APPDATA%\com.mara.pos\pos.db`). Fuera del bundle: sobrevive updates y
/// reinstalaciones.
fn offline_db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("no se pudo resolver el directorio de datos de la app: {error}"))?;
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("no se pudo crear {}: {error}", dir.display()))?;
    Ok(dir.join("pos.db"))
}

/// Log del sidecar junto a los logs de la app, para soporte en una caja sin
/// consola. Si no se puede abrir, el hijo simplemente no escribe salida.
fn sidecar_log_file(app: &AppHandle) -> Option<std::fs::File> {
    let dir = app.path().app_log_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("sidecar.log"))
        .ok()
}

/// Anota una linea del shell en el mismo log del sidecar. En Windows no hay
/// consola, asi que el archivo es el unico lugar donde soporte ve los avisos.
fn log_line(app: &AppHandle, message: &str) {
    if let Some(mut file) = sidecar_log_file(app) {
        let _ = writeln!(file, "[mara-pos] {message}");
    }
}

/// Clave publica del lease configurada para esta instalacion: el entorno del
/// lanzador manda sobre la del build. `None` si no hay ninguna.
fn pick_lease_pubkey(runtime: Option<&str>, build: Option<&str>) -> Option<String> {
    for candidate in [runtime, build] {
        if let Some(raw) = candidate {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Ancla configurada para este arranque (`MARA_POS_LEASE_PUBKEY` de entorno o de
/// build). `None` = instalacion sin ancla: el sidecar queda en modo degradado.
fn lease_pubkey_configured() -> Option<String> {
    let from_env = std::env::var(LEASE_PUBKEY_ENV).ok();
    pick_lease_pubkey(from_env.as_deref(), BUILD_LEASE_PUBKEY)
}

/// Escribe `lease-pubkey.txt` junto a la base local, que es donde lo busca el
/// sidecar (`modules/offline/server/trust-anchor.ts`). Si el archivo ya tiene la
/// misma clave no se toca. Devuelve la ruta escrita.
fn write_lease_pubkey_file(dir: &Path, key: &str) -> Result<PathBuf, String> {
    let path = dir.join(LEASE_PUBKEY_FILE);

    if let Ok(existing) = std::fs::read_to_string(&path) {
        if existing.trim() == key {
            return Ok(path);
        }
    }

    std::fs::write(&path, format!("{key}\n"))
        .map_err(|error| format!("no se pudo escribir {}: {error}", path.display()))?;

    Ok(path)
}

/// Base del API del backend para el sidecar (`NEXT_PUBLIC_API_URL`): la
/// variable `MARA_POS_API_URL`, si no la del build, y si no el dominio de
/// produccion.
const DEFAULT_API_URL: &str = "https://medizins.com";

fn api_base_url() -> String {
    if let Ok(explicit) = std::env::var("MARA_POS_API_URL") {
        let trimmed = explicit.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    if let Some(build_time) = option_env!("MARA_POS_API_URL") {
        let trimmed = build_time.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    DEFAULT_API_URL.to_string()
}

/// Secreto de firma de sesion de NextAuth por instalacion: se genera una vez y
/// se guarda en `app_data_dir()/nexauth-secret.txt`. Sin el, NextAuth responde
/// "Server error: There is a problem with the server configuration".
fn ensure_auth_secret(app: &AppHandle) -> Result<String, String> {
    if let Ok(explicit) = std::env::var("MARA_POS_NEXTAUTH_SECRET") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }

    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("no se pudo resolver la carpeta de datos de la app: {error}"))?;
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("no se pudo crear {}: {error}", dir.display()))?;
    let path = dir.join("nexauth-secret.txt");

    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if trimmed.len() >= 32 {
            return Ok(trimmed.to_string());
        }
    }

    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes)
        .map_err(|error| format!("no se pudo generar el secreto de sesion: {error}"))?;
    let secret: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    std::fs::write(&path, &secret)
        .map_err(|error| format!("no se pudo guardar {}: {error}", path.display()))?;

    Ok(secret)
}

/// Clave de cifrado por campo de pos.db (H3): 32 bytes hex en
/// `app_data_dir()/db-key.txt`, fuera de la base. Una copia de pos.db sin esta
/// clave no se puede descifrar.
fn ensure_db_key(app: &AppHandle) -> Result<String, String> {
    if let Ok(explicit) = std::env::var("MARA_POS_DB_KEY") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }

    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("no se pudo resolver la carpeta de datos de la app: {error}"))?;
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("no se pudo crear {}: {error}", dir.display()))?;
    let path = dir.join("db-key.txt");

    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if trimmed.len() == 64 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
            return Ok(trimmed.to_string());
        }
    }

    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes)
        .map_err(|error| format!("no se pudo generar la clave de la base: {error}"))?;
    let key: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    std::fs::write(&path, &key)
        .map_err(|error| format!("no se pudo guardar {}: {error}", path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }

    Ok(key)
}

fn spawn_sidecar(app: &AppHandle, port: u16) -> Result<Child, String> {
    let dir = sidecar_dir(app)?;
    let db_path = offline_db_path(app)?;
    let node = node_program(&dir);
    let auth_secret = ensure_auth_secret(app)?;
    let db_key = ensure_db_key(app)?;
    let loopback_url = format!("http://127.0.0.1:{port}");

    let mut command = Command::new(&node);
    command
        .arg("--experimental-sqlite")
        .arg("server.js")
        .current_dir(&dir)
        .env("HOSTNAME", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("NODE_ENV", "production")
        .env("NEXT_PUBLIC_BUILD_TARGET", "desktop")
        .env("OFFLINE_DB_PATH", &db_path)
        .env("MARA_POS_DB_KEY", &db_key)
        // NextAuth: sin secreto la app responde "Server error"; la URL de
        // callbacks es el loopback de este arranque.
        .env("NEXTAUTH_SECRET", &auth_secret)
        .env("NEXTAUTH_URL", &loopback_url)
        .env("NEXTAUTH_URL_INTERNAL", &loopback_url)
        // A donde apunta /api/proxy: el backend de Medizin.
        .env("NEXT_PUBLIC_API_URL", api_base_url())
        // F6: la version de la app para comparar contra `min_app_version`.
        .env(APP_VERSION_ENV, app.package_info().version.to_string())
        .stdin(Stdio::null());

    // S28/H2: el ancla de confianza del lease vive FUERA de la base editable. Se
    // exporta al sidecar y se escribe junto a `pos.db` cuando esta configurada.
    // Si no lo esta, no se inventa una: el sidecar lee la copia de la base y el
    // estado queda marcado como degradado (`leaseTrust.degraded`).
    if let Some(pubkey) = lease_pubkey_configured() {
        command.env(LEASE_PUBKEY_ENV, &pubkey);

        match db_path.parent().map(|folder| write_lease_pubkey_file(folder, &pubkey)) {
            Some(Ok(path)) => log_line(
                app,
                &format!(
                    "ancla de confianza del lease exportada al sidecar ({})",
                    path.display()
                ),
            ),
            Some(Err(message)) => log_line(
                app,
                &format!("AVISO: no se pudo escribir el ancla del lease: {message}"),
            ),
            None => log_line(
                app,
                "AVISO: no se pudo resolver la carpeta de la base local para el ancla del lease",
            ),
        }
    } else {
        log_line(
            app,
            "AVISO: ancla de confianza del lease sin configurar (MARA_POS_LEASE_PUBKEY): \
             el sidecar lee la clave publica de la base local (estado degradado)",
        );
    }

    if let Some(log) = sidecar_log_file(app) {
        let stderr = log.try_clone().ok();
        command.stdout(Stdio::from(log));
        match stderr {
            Some(handle) => command.stderr(Stdio::from(handle)),
            None => command.stderr(Stdio::null()),
        };
    } else {
        command.stdout(Stdio::null()).stderr(Stdio::null());
    }

    command.spawn().map_err(|error| {
        format!(
            "no se pudo iniciar el sidecar con `{node}`: {error}. \
             Instala Node 22 LTS o define MARA_POS_NODE con la ruta al ejecutable."
        )
    })
}

/// Sondea con un GET minimo que el sidecar ya sirve HTTP. Cualquier respuesta
/// HTTP valida cuenta como viva (el `/` puede redirigir al login).
fn http_probe(address: SocketAddr) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&address, PROBE_CONNECT_TIMEOUT) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(PROBE_IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(PROBE_IO_TIMEOUT));

    let request = format!(
        "GET / HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut buffer = [0u8; 64];
    match stream.read(&mut buffer) {
        Ok(read) if read > 0 => String::from_utf8_lossy(&buffer[..read]).starts_with("HTTP/"),
        _ => false,
    }
}

fn wait_for_sidecar(port: u16, child: &mut Child) -> Result<(), String> {
    let deadline = Instant::now() + SIDECAR_BOOT_TIMEOUT;
    let address: SocketAddr = format!("127.0.0.1:{port}")
        .parse()
        .map_err(|error| format!("direccion del sidecar invalida: {error}"))?;

    while Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "el sidecar termino antes de responder (estado: {status}). \
                 Revisa el log sidecar.log en el directorio de logs de la app."
            ));
        }
        if http_probe(address) {
            return Ok(());
        }
        std::thread::sleep(PROBE_INTERVAL);
    }

    Err(format!(
        "el sidecar no respondio en 127.0.0.1:{port} despues de {} s",
        SIDECAR_BOOT_TIMEOUT.as_secs()
    ))
}

fn stop_sidecar(app: &AppHandle) {
    let Some(state) = app.try_state::<SidecarState>() else {
        return;
    };
    let Ok(mut guard) = state.0.lock() else {
        return;
    };
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/* ------------------------------------------------------------------ */
/* S28 (T31): actualizaciones y portero local                          */
/* ------------------------------------------------------------------ */

/// Codigo HTTP de una linea de estado (`HTTP/1.1 200 OK`).
fn parse_status_code(status_line: &str) -> Option<u16> {
    let mut partes = status_line.split_whitespace();
    let _version = partes.next()?;
    partes.next()?.parse::<u16>().ok()
}

/// Valor de una cabecera HTTP (busqueda sin distinguir mayusculas).
fn header_value(headers: &str, name: &str) -> Option<String> {
    for linea in headers.lines() {
        if let Some((clave, valor)) = linea.split_once(':') {
            if clave.trim().eq_ignore_ascii_case(name) {
                return Some(valor.trim().to_string());
            }
        }
    }
    None
}

/// Posicion del primer `\r\n` en bytes, o `None` si no hay mas lineas.
fn posicion_crlf(bytes: &[u8]) -> Option<usize> {
    bytes.windows(2).position(|par| par == b"\r\n")
}

/// Decodifica un cuerpo `Transfer-Encoding: chunked` (formato `tamano\r\ndatos\r\n`).
///
/// Opera sobre BYTES: el cuerpo trae acentos ("Actualización") y el tamano del
/// chunk es un indice de bytes, no de caracteres. Cortar un `&str` por ese indice
/// hace panico cuando cae dentro de un caracter multibyte (y la respuesta cruda
/// pasa antes por `from_utf8_lossy`, que corre los tamanos). El resultado se arma
/// en un `Vec<u8>` y se convierte al final con `from_utf8_lossy`.
fn decode_chunked(body: &str) -> Result<String, String> {
    let mut restante = body.as_bytes();
    let mut salida: Vec<u8> = Vec::new();

    loop {
        let Some(fin_linea) = posicion_crlf(restante) else {
            return Err("chunked truncado: falta la linea de tamano".to_string());
        };

        let linea_tamano = &restante[..fin_linea];
        let despues = &restante[fin_linea + 2..];

        // Un `;extension` despues del tamano se ignora.
        let hex = std::str::from_utf8(linea_tamano)
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let tamano = usize::from_str_radix(hex, 16)
            .map_err(|_| format!("chunked invalido: tamano {hex:?}"))?;

        if tamano == 0 {
            return Ok(String::from_utf8_lossy(&salida).into_owned());
        }

        if despues.len() < tamano + 2 {
            return Err("chunked truncado: faltan datos".to_string());
        }

        salida.extend_from_slice(&despues[..tamano]);
        restante = &despues[tamano + 2..];
    }
}

/// Separa una respuesta HTTP cruda en (estado, cuerpo), resolviendo chunked.
fn parse_http_response(raw: &str) -> Result<(u16, String), String> {
    let Some((cabecera, cuerpo)) = raw.split_once("\r\n\r\n") else {
        return Err("respuesta HTTP sin cabecera".to_string());
    };

    let (linea_estado, headers) = cabecera
        .split_once("\r\n")
        .map(|(linea, resto)| (linea, resto))
        .unwrap_or((cabecera, ""));

    let estado = parse_status_code(linea_estado)
        .ok_or_else(|| format!("linea de estado invalida: {linea_estado:?}"))?;

    let chunked = header_value(headers, "transfer-encoding")
        .map(|valor| valor.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);

    if chunked {
        return Ok((estado, decode_chunked(cuerpo)?));
    }

    Ok((estado, cuerpo.to_string()))
}

/// POST minimo de JSON al sidecar por loopback (sin dependencias HTTP extra: el
/// unico consumidor es el portero de actualizacion).
fn sidecar_post_json(port: u16, path: &str, body: &str) -> Result<(u16, String), String> {
    let address: SocketAddr = format!("127.0.0.1:{port}")
        .parse()
        .map_err(|error| format!("direccion del sidecar invalida: {error}"))?;

    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))
        .map_err(|error| format!("no se pudo conectar al sidecar: {error}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n\
         Accept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );

    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("no se pudo enviar el pedido al sidecar: {error}"))?;
    let _ = stream.flush();

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|error| format!("no se pudo leer la respuesta del sidecar: {error}"))?;

    parse_http_response(&String::from_utf8_lossy(&raw))
}

/// Rechazo conservador del portero: no se pudo leer el estado local (F1).
fn fail_closed_gate(detail: &str) -> Value {
    json!({
        "allowed": false,
        "turnOpen": false,
        "counts": { "pending": 0, "conflicts": 0, "zPending": 0, "uncountedNegatives": 0 },
        "reasons": [{
            "code": "LOCAL_STATUS_UNKNOWN",
            "message": format!(
                "no se pudo leer el estado local del turno y la cola; la actualización se difiere hasta poder verificarlo ({detail})"
            ),
        }],
        "readError": detail,
    })
}

fn sidecar_port(app: &AppHandle) -> Option<u16> {
    app.try_state::<SidecarPort>().map(|state| state.0)
}

/// Pide al sidecar el veredicto del portero de actualizacion (F1). Cualquier
/// fallo de comunicacion se traduce en un rechazo con motivo, nunca en un "si".
fn request_update_gate(port: u16) -> Value {
    let body = json!({ "url": UPDATE_GATE_PATH, "method": "GET" }).to_string();

    match sidecar_post_json(port, SIDECAR_API_PATH, &body) {
        Ok((200, respuesta)) => match serde_json::from_str::<Value>(&respuesta) {
            Ok(json) => match json.get("data") {
                Some(data) if data.get("allowed").map(Value::is_boolean).unwrap_or(false) => {
                    data.clone()
                }
                _ => fail_closed_gate("respuesta del sidecar sin datos del portero"),
            },
            Err(error) => fail_closed_gate(&format!("respuesta ilegible: {error}")),
        },
        Ok((estado, _)) => fail_closed_gate(&format!("el sidecar respondio {estado}")),
        Err(error) => fail_closed_gate(&error),
    }
}

/// Marca de descarga de actualizacion en curso (F2). Si la app muere a mitad de
/// la descarga (corte de luz, kill), el arranque siguiente la encuentra y
/// reintenta cuando el portero lo permite (turno cerrado y cola vacia).
const UPDATE_PENDING_FILE: &str = "update-pending.txt";

fn marcar_descarga_pendiente(dir: &Path, version: &str) -> Result<(), String> {
    std::fs::create_dir_all(dir)
        .map_err(|error| format!("no se pudo crear {}: {error}", dir.display()))?;
    std::fs::write(dir.join(UPDATE_PENDING_FILE), version.trim())
        .map_err(|error| format!("no se pudo marcar la descarga pendiente: {error}"))
}

fn leer_descarga_pendiente(dir: &Path) -> Option<String> {
    let texto = std::fs::read_to_string(dir.join(UPDATE_PENDING_FILE)).ok()?;
    let version = texto.trim();
    if version.is_empty() {
        None
    } else {
        Some(version.to_string())
    }
}

fn limpiar_descarga_pendiente(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(UPDATE_PENDING_FILE));
}

/// Compara dos versiones "X.Y.Z" componente a componente (descarta sufijos de
/// pre-release/build tras '-' o '+'). "1.0.10" es MAYOR que "1.0.9".
fn comparar_versiones(a: &str, b: &str) -> std::cmp::Ordering {
    fn partes(v: &str) -> Vec<u64> {
        v.trim()
            .trim_start_matches('v')
            .split(['-', '+'])
            .next()
            .unwrap_or("")
            .split('.')
            .map(|p| p.trim().parse::<u64>().unwrap_or(0))
            .collect()
    }

    let mut pa = partes(a);
    let mut pb = partes(b);
    let largo = pa.len().max(pb.len());
    pa.resize(largo, 0);
    pb.resize(largo, 0);
    pa.cmp(&pb)
}

/// Consulta el endpoint firmado del updater (F1, F5).
///
/// Devuelve `available`, `up_to_date` o `unreachable`. Un fallo del endpoint o
/// del bucket NUNCA se reporta como `up_to_date`.
#[tauri::command]
async fn update_check(app: AppHandle) -> Value {
    let current = app.package_info().version.to_string();

    let updater = match app.updater() {
        Ok(updater) => updater,
        Err(error) => {
            return json!({
                "status": "unreachable",
                "currentVersion": current,
                "detail": error.to_string(),
            })
        }
    };

    match updater.check().await {
        Ok(Some(update)) => {
            let current_version = if update.current_version.trim().is_empty() {
                current
            } else {
                update.current_version.clone()
            };

            json!({
                "status": "available",
                "version": update.version,
                "currentVersion": current_version,
            })
        }
        Ok(None) => json!({ "status": "up_to_date", "currentVersion": current }),
        Err(error) => json!({
            "status": "unreachable",
            "currentVersion": current,
            "detail": error.to_string(),
        }),
    }
}

/// Portero de actualizacion del lado del shell: pregunta al sidecar si hay turno
/// abierto o pendientes en la cola antes de dejar instalar (F1).
#[tauri::command]
fn update_gate(app: AppHandle) -> Value {
    match sidecar_port(&app) {
        Some(port) => request_update_gate(port),
        None => fail_closed_gate("el sidecar no tiene puerto asignado"),
    }
}

/// Descarga e instala la actualizacion, volviendo a pasar el portero (F1).
///
/// Si el portero la difiere, responde `deferred: true` sin descargar nada. Si
/// no hay actualizacion, `upToDate: true`. Si instala, relanza la aplicacion.
#[tauri::command]
async fn update_install(app: AppHandle) -> Result<Value, String> {
    let Some(port) = sidecar_port(&app) else {
        return Ok(json!({ "installed": false, "deferred": true }));
    };

    let gate = request_update_gate(port);

    if gate.get("allowed").and_then(Value::as_bool) != Some(true) {
        return Ok(json!({
            "installed": false,
            "deferred": true,
            "gate": gate,
        }));
    }

    let updater = app.updater().map_err(|error| error.to_string())?;

    let Some(update) = updater.check().await.map_err(|error| error.to_string())? else {
        return Ok(json!({ "installed": false, "deferred": false, "upToDate": true }));
    };

    // F2: la marca queda escrita ANTES de descargar. Si la luz se corta a mitad
    // de la descarga, el proximo arranque la ve y reintenta cuando el portero lo
    // permite; el turno no se toca.
    if let Ok(dir) = app.path().app_data_dir() {
        let _ = marcar_descarga_pendiente(&dir, &update.version);
    }

    update
        .download_and_install(|_chunk, _total| {}, || {})
        .await
        .map_err(|error| error.to_string())?;

    // F2/F3: el reinicio es lo que aplica el instalador; el turno ya se guardo en
    // SQLite (WAL) y se rearma al volver a abrir.
    app.restart();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Muestra el motivo del fallo en una ventana nativa: sin esto la app salia
/// sin abrir ninguna ventana y el doble clic parecia "no hacer nada".
fn mostrar_error_fatal(app: &AppHandle, message: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    log_line(app, &format!("ERROR FATAL: {message}"));
    app.dialog()
        .message(message)
        .title("Mara POS no pudo iniciar")
        .kind(MessageDialogKind::Error)
        .blocking_show();
}

/// Arranca el sidecar y abre la ventana principal. Devuelve el motivo cuando
/// algo falla para que el llamador se lo muestre a la persona.
fn arrancar_shell(app: &AppHandle) -> Result<(), String> {
    let port = free_loopback_port()
        .map_err(|error| format!("no se pudo reservar un puerto local libre: {error}"))?;

    // S28: el puerto queda disponible para los comandos del updater.
    app.manage(SidecarPort(port));

    let mut child = spawn_sidecar(app, port)?;
    if let Err(message) = wait_for_sidecar(port, &mut child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(message);
    }

    {
        let state = app.state::<SidecarState>();
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "el lock del sidecar quedo envenenado".to_string())?;
        *guard = Some(child);
    }

    let url: tauri::Url = format!("http://127.0.0.1:{port}")
        .parse()
        .map_err(|error| format!("URL del sidecar invalida: {error}"))?;

    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("Mara POS")
        .inner_size(1280.0, 800.0)
        .min_inner_size(1024.0, 600.0)
        .resizable(true)
        .fullscreen(false)
        .build()
        .map(|_| ())
        .map_err(|error| format!("no se pudo abrir la ventana principal: {error}"))?;

    // F2: si quedo una descarga de actualizacion a medias (corte de luz), se
    // retoma en segundo plano respetando el portero (turno abierto / pendientes).
    retomar_descarga_pendiente(app.clone());

    Ok(())
}

/// Reanuda una descarga de actualizacion que quedo a medias (F2), en segundo
/// plano: espera a que el portero permita instalar (sin turno abierto ni
/// pendientes), reintenta la descarga y reinicia. El turno local no se toca.
fn retomar_descarga_pendiente(app: AppHandle) {
    let Ok(dir) = app.path().app_data_dir() else { return };

    if leer_descarga_pendiente(&dir).is_none() {
        return;
    }

    std::thread::spawn(move || loop {
        let Ok(dir) = app.path().app_data_dir() else { return };
        let Some(pendiente) = leer_descarga_pendiente(&dir) else { return };
        let actual = app.package_info().version.to_string();

        // La version nueva ya quedo instalada tras el reinicio: se limpia la marca.
        if comparar_versiones(&actual, &pendiente) != std::cmp::Ordering::Less {
            limpiar_descarga_pendiente(&dir);
            return;
        }

        let Some(port) = sidecar_port(&app) else {
            std::thread::sleep(Duration::from_secs(30));
            continue;
        };

        let gate = request_update_gate(port);

        if gate.get("allowed").and_then(Value::as_bool) == Some(true) {
            let intento = tauri::async_runtime::block_on(async {
                let updater = app.updater().map_err(|error| error.to_string())?;

                match updater.check().await.map_err(|error| error.to_string())? {
                    Some(update) => {
                        let _ = marcar_descarga_pendiente(&dir, &update.version);
                        update
                            .download_and_install(|_chunk, _total| {}, || {})
                            .await
                            .map_err(|error| error.to_string())?;
                        Ok::<bool, String>(true)
                    }
                    None => Ok::<bool, String>(false),
                }
            });

            match intento {
                Ok(true) => app.restart(),
                Ok(false) => {
                    limpiar_descarga_pendiente(&dir);
                    return;
                }
                Err(error) => log_line(
                    &app,
                    &format!("AVISO: reintento de descarga de actualizacion fallo: {error}"),
                ),
            }
        }

        std::thread::sleep(Duration::from_secs(60));
    });
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_log::Builder::default().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(SidecarState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![update_check, update_gate, update_install])
        .setup(|app| {
            let handle = app.handle().clone();

            if let Err(message) = arrancar_shell(&handle) {
                mostrar_error_fatal(&handle, &message);
                std::process::exit(1);
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error al construir la aplicacion Tauri de Mara POS")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                stop_sidecar(app_handle);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compara_versiones_numericamente() {
        use std::cmp::Ordering;
        assert_eq!(comparar_versiones("1.0.10", "1.0.9"), Ordering::Greater);
        assert_eq!(comparar_versiones("1.0.9", "1.0.10"), Ordering::Less);
        assert_eq!(comparar_versiones("1.0.11", "1.0.11"), Ordering::Equal);
        assert_eq!(comparar_versiones("v1.2.0", "1.2"), Ordering::Equal);
        assert_eq!(comparar_versiones("2.0.0-beta.1", "2.0.0"), Ordering::Equal);
    }

    #[test]
    fn marca_de_descarga_pendiente_ida_y_vuelta() {
        let dir = std::env::temp_dir().join(format!("mara-pos-f2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(leer_descarga_pendiente(&dir), None);
        marcar_descarga_pendiente(&dir, "1.0.12").expect("marca");
        assert_eq!(leer_descarga_pendiente(&dir).as_deref(), Some("1.0.12"));
        limpiar_descarga_pendiente(&dir);
        assert_eq!(leer_descarga_pendiente(&dir), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parsea_el_codigo_de_estado_http() {
        assert_eq!(parse_status_code("HTTP/1.1 200 OK"), Some(200));
        assert_eq!(parse_status_code("HTTP/1.1 409 Conflict"), Some(409));
        assert_eq!(parse_status_code("basura"), None);
    }

    #[test]
    fn separa_una_respuesta_con_content_length() {
        let raw = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 17\r\n\r\n{\"allowed\":true}\n";
        let (status, body) = parse_http_response(raw).expect("respuesta valida");

        assert_eq!(status, 200);
        assert_eq!(body, "{\"allowed\":true}\n");
    }

    #[test]
    fn decodifica_una_respuesta_chunked() {
        // `{"ok":` son 6 bytes; `true}\n` son otros 6.
        let raw = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n6\r\n{\"ok\":\r\n6\r\ntrue}\n\r\n0\r\n\r\n";
        let (status, body) = parse_http_response(raw).expect("respuesta valida");

        assert_eq!(status, 200);
        assert_eq!(body, "{\"ok\":true}\n");
    }

    // 5: el cuerpo del portero de actualizacion trae acentos ("Actualización").
    // El corte del chunk puede caer dentro de un caracter multibyte: cortar el
    // `&str` por el indice del tamano era un panico. Se decodifica por bytes.
    #[test]
    fn decodifica_chunked_con_acentos_partidos_entre_chunks() {
        let cuerpo = "{\"mensaje\":\"Actualización disponible\"}";
        let bytes = cuerpo.as_bytes();
        // Corte en el limite de un caracter (antes de la 'ó').
        let corte = "{\"mensaje\":\"Actualizaci".len();
        let raw = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            corte,
            &cuerpo[..corte],
            bytes.len() - corte,
            &cuerpo[corte..]
        );

        let (status, body) = parse_http_response(&raw).expect("respuesta valida");

        assert_eq!(status, 200);
        assert_eq!(body, cuerpo);
    }

    #[test]
    fn un_tamano_de_chunk_dentro_de_un_caracter_multibyte_no_panica() {
        // El tamano declarado (1) cae en medio de la 'ó' (2 bytes): el indice de
        // bytes no es un limite de caracter. Se decodifica lossy, sin panico.
        let raw = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
Transfer-Encoding: chunked\r\n\r\n1\r\nó\r\n0\r\n\r\n";

        let (status, body) = parse_http_response(raw).expect("no panica");

        assert_eq!(status, 200);
        assert_eq!(body, "\u{FFFD}");
    }

    #[test]
    fn una_respuesta_truncada_es_error_y_no_un_falso_exito() {
        assert!(parse_http_response("sin cabecera").is_err());
        assert!(parse_http_response("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nab").is_err());
    }

    #[test]
    fn el_entorno_manda_sobre_la_clave_del_build() {
        assert_eq!(
            pick_lease_pubkey(Some(" clave-entorno "), Some("clave-build")),
            Some("clave-entorno".to_string())
        );
        assert_eq!(
            pick_lease_pubkey(Some("   "), Some("clave-build")),
            Some("clave-build".to_string())
        );
        assert_eq!(pick_lease_pubkey(None, None), None);
    }

    #[test]
    fn escribe_el_ancla_junto_a_la_base_y_no_duplica() {
        let dir = std::env::temp_dir().join(format!(
            "mara-pos-ancla-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("carpeta temporal");

        let path = write_lease_pubkey_file(&dir, "ancla-base64").expect("escribe el ancla");
        assert_eq!(path, dir.join(LEASE_PUBKEY_FILE));
        assert_eq!(
            std::fs::read_to_string(&path).expect("lee el ancla"),
            "ancla-base64\n"
        );

        // Reescribir con la misma clave es idempotente.
        let otra = write_lease_pubkey_file(&dir, "ancla-base64").expect("idempotente");
        assert_eq!(otra, path);
        assert_eq!(
            std::fs::read_to_string(&path).expect("lee el ancla"),
            "ancla-base64\n"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn el_rechazo_conservador_nunca_habilita_la_instalacion() {
        let gate = fail_closed_gate("sidecar caido");

        assert_eq!(gate.get("allowed").and_then(Value::as_bool), Some(false));
        assert_eq!(
            gate.pointer("/reasons/0/code").and_then(Value::as_str),
            Some("LOCAL_STATUS_UNKNOWN")
        );
        assert!(gate
            .pointer("/reasons/0/message")
            .and_then(Value::as_str)
            .unwrap_or("")
            .contains("sidecar caido"));
    }
}
