// Ambient declarations for the type check (jsconfig.json). Not loaded by the page.
interface Window {
    /** Present inside the Tauri webview; absent in a plain browser (the dev harness injects a stand-in). */
    __TAURI__?: import('../src/core/ipc.js').TauriBridge;
}
