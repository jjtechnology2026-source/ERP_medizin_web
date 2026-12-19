fn main() {
    // `bundle.resources` declara `sidecar/` y Tauri valida que exista al
    // compilar, pero la carpeta la crea `scripts/build-desktop.sh` en cada
    // build. Sin esto, un `cargo check` en un checkout limpio falla por una
    // precondicion que no es del codigo. El recurso real se valida al empaquetar.
    let sidecar = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("sidecar");
    let _ = std::fs::create_dir_all(sidecar);

    tauri_build::build()
}
