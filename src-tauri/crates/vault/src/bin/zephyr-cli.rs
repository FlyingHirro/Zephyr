// zephyr-cli: the Zephyr vault commands without a window, printing JSON.
// A separate binary (not a flag on the app) so it is a normal console program
// on Windows too, where the app is built for the GUI subsystem. See src/cli.rs; it builds without Tauri or a WebView.

fn main() {
    std::process::exit(zephyr_vault::cli::main(std::env::args().skip(1).collect()));
}
