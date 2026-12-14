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

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// Espera maxima a que el sidecar conteste el primer HTTP. El primer arranque
/// en frio de Next standalone puede tardar varios segundos en un disco lento.
const SIDECAR_BOOT_TIMEOUT: Duration = Duration::from_secs(45);
const PROBE_INTERVAL: Duration = Duration::from_millis(200);
const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_millis(300);
const PROBE_IO_TIMEOUT: Duration = Duration::from_millis(500);

/// Handle del proceso sidecar. Se guarda para matarlo en `RunEvent::Exit`.
struct SidecarState(Mutex<Option<Child>>);

fn err_box(message: impl Into<String>) -> Box<dyn std::error::Error> {
    Box::new(std::io::Error::other(message.into()))
}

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

/// Node para lanzar el sidecar: `MARA_POS_NODE` explicito, un `node(.exe)`
/// empaquetado junto al sidecar (cuando el instalador lo incluya) o `node` del
/// PATH. Hoy el scaffold no empaqueta el runtime de Node; ver docs.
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

fn spawn_sidecar(app: &AppHandle, port: u16) -> Result<Child, String> {
    let dir = sidecar_dir(app)?;
    let db_path = offline_db_path(app)?;
    let node = node_program(&dir);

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
        .stdin(Stdio::null());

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_log::Builder::default().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(SidecarState(Mutex::new(None)))
        .setup(|app| {
            let handle = app.handle().clone();
            let port = free_loopback_port()
                .map_err(|error| err_box(format!("no se pudo reservar un puerto local libre: {error}")))?;

            let mut child = spawn_sidecar(&handle, port).map_err(err_box)?;
            if let Err(message) = wait_for_sidecar(port, &mut child) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(err_box(message));
            }

            {
                let state = app.state::<SidecarState>();
                let mut guard = state
                    .0
                    .lock()
                    .map_err(|_| err_box("el lock del sidecar quedo envenenado"))?;
                *guard = Some(child);
            }

            let url: tauri::Url = format!("http://127.0.0.1:{port}")
                .parse()
                .map_err(|error| err_box(format!("URL del sidecar invalida: {error}")))?;

            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Mara POS")
                .inner_size(1280.0, 800.0)
                .min_inner_size(1024.0, 600.0)
                .resizable(true)
                .fullscreen(false)
                .build()?;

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
