//! Graph layout commands: seed, tick, stop.

use crate::*;

/// Start the layout. `edges` arrive as flat index pairs into `nodes`, in the
/// same order the frontend renders, so a tick needs no id lookup.
#[tauri::command(async)]
pub fn graph_seed(
    nodes: Vec<String>,
    edges: Vec<usize>,
    positions: Option<Vec<f64>>,
    generation: Option<u64>,
    state: tauri::State<'_, AppState>,
) -> Result<GraphTick, String> {
    let mut sim = make_sim(nodes, edges)?;
    // Positions the canvas already has, in the same order as `nodes`: refreshing
    // the index should nudge the layout, not scatter it back to the spiral.
    if let Some(p) = positions {
        if p.len() == sim.pos.len() {
            sim.pos = p;
        }
    }
    let tick = sim_step(&mut sim);
    slot_seed(&state.graph, sim, generation.unwrap_or(0))?;
    Ok(tick)
}

/// Advance one frame. `hold` is `[index, x, y]` for a node being dragged.
#[tauri::command(async)]
pub fn graph_tick(
    hold: Option<[f64; 3]>,
    generation: Option<u64>,
    state: tauri::State<'_, AppState>,
) -> Result<GraphTick, String> {
    slot_tick(&state.graph, hold, generation.unwrap_or(0))
}

#[tauri::command]
pub fn graph_stop(generation: Option<u64>, state: tauri::State<'_, AppState>) -> Result<(), String> {
    slot_stop(&state.graph, generation.unwrap_or(0))
}
