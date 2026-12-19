// Evita la ventana de consola extra en Windows release. NO QUITAR.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    mara_pos_lib::run();
}
