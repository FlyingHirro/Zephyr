//! The browser tests' dev server: see src/dev_server.rs.

fn main() {
    if let Err(e) = zephyr::dev_server::main() {
        eprintln!("zephyr-dev-server: {e}");
        std::process::exit(1);
    }
}
