//! The graph view's force-directed layout: constants shared with graph.js and
//! the harness (tests/fixtures/graph-physics.json), the simulation and the
//! generation-tagged slot that holds it while the view is open.

use crate::*;

// Graph physics moved here: the spatial hash makes repulsion near-linear, so the
// old canvas cap of 380 nodes is no longer the limit.
pub(crate) const MAX_GRAPH_NODES: usize = 4000;

pub(crate) const MAX_GRAPH_EDGES: usize = 8000;

// The layout's numbers, one copy of them shared with the page and the dev harness
// through tests/fixtures/graph-physics.json: repulsion takes a node's own size into
// account and grows with the vault, a hub's springs are weak, gravity weakens as
// notes are added, and no two notes may end up drawn on top of each other.
pub(crate) const GRAPH_CELL: f64 = 200.0;

pub(crate) const GRAPH_REPULSION_RANGE2: f64 = GRAPH_CELL * GRAPH_CELL;

pub(crate) const GRAPH_REPULSION: f64 = 2600.0;

pub(crate) const GRAPH_CONTACT_GAP: f64 = 1.35;

pub(crate) const GRAPH_REPULSION_NODES: f64 = 300.0;

pub(crate) const GRAPH_CONTACT: f64 = 0.6;

pub(crate) const GRAPH_SPRING: f64 = 0.9;

pub(crate) const GRAPH_SPRING_REST: f64 = 78.0;

pub(crate) const GRAPH_REST_PER_DEGREE: f64 = 12.0;

pub(crate) const GRAPH_GRAVITY: f64 = 0.0012;

pub(crate) const GRAPH_GRAVITY_NODES: f64 = 400.0;

pub(crate) const GRAPH_VELOCITY_CLAMP: f64 = 14.0;

pub(crate) const GRAPH_DAMPING: f64 = 0.55;

// B142: 0.94 cooled a layout out after ~62 steps, before groups had room to
// separate; 0.99 runs ~390 steps to the same floor.
pub(crate) const GRAPH_ALPHA_DECAY: f64 = 0.99;

pub(crate) const GRAPH_ALPHA_FLOOR: f64 = 0.02;

pub(crate) const GRAPH_DRAG_ALPHA_FLOOR: f64 = 0.12;

pub(crate) const GRAPH_RELAX_SWEEPS: usize = 3;

pub(crate) const GRAPH_NODE_RADIUS_BASE: f64 = 3.5;

pub(crate) const GRAPH_NODE_RADIUS_PER_DEGREE: f64 = 2.4;

pub(crate) const GRAPH_NODE_RADIUS_MAX: f64 = 13.0;

/// The radius a node of this degree draws at. The page paints the same shape, and
/// the fixture pins the formula.
pub(crate) fn graph_radius(degree: usize) -> f64 {
    let room = GRAPH_NODE_RADIUS_BASE + (degree as f64).sqrt() * GRAPH_NODE_RADIUS_PER_DEGREE;
    if room > GRAPH_NODE_RADIUS_MAX {
        GRAPH_NODE_RADIUS_MAX
    } else {
        room
    }
}

/// One frame of the force-directed layout. Positions are flat `[x, y, ...]`,
/// in the order the frontend seeded them.
#[derive(Serialize, Clone)]
pub struct GraphTick {
    pub positions: Vec<f64>,
    pub alpha: f64,
}

/// The layout's own state: positions, velocities, an edge index and a spatial
/// hash rebuilt per tick. Held while the graph view is open.
#[derive(Default)]
pub(crate) struct GraphSim {
    pub(crate) ids: Vec<String>,
    pub(crate) pos: Vec<f64>,
    pub(crate) vel: Vec<f64>,
    pub(crate) edges: Vec<(usize, usize)>,
    /// Distinct neighbours per node and the radius they draw at. Both decide how
    /// much room a node needs: repulsion, spring stiffness and contact use them.
    pub(crate) degree: Vec<usize>,
    pub(crate) radius: Vec<f64>,
    pub(crate) alpha: f64,
    pub(crate) anchor: (f64, f64),
    pub(crate) hold: Option<(usize, f64, f64)>,
}

/// The open graph's layout, with the generation the page gave it. Seeds, ticks
/// and stops run on the thread pool and can overtake one another; generations
/// keep a stop from being undone by a seed that was already on its way, and a
/// tick for an old layout from moving a new one. Generation 0 means "untagged".
#[derive(Default)]
pub(crate) struct GraphSlot {
    pub(crate) sim: Option<GraphSim>,
    pub(crate) generation: u64,
    /// The newest generation the page has closed.
    pub(crate) stopped: u64,
}

pub(crate) fn slot_seed(slot: &Mutex<GraphSlot>, sim: GraphSim, generation: u64) -> Result<(), String> {
    let mut slot = slot.lock().map_err(|e| e.to_string())?;
    if generation != 0 && (generation <= slot.stopped || generation < slot.generation) {
        return Err("That graph layout was already closed or replaced".to_string());
    }
    slot.sim = Some(sim);
    slot.generation = generation;
    Ok(())
}

pub(crate) fn slot_tick(slot: &Mutex<GraphSlot>, hold: Option<[f64; 3]>, generation: u64) -> Result<GraphTick, String> {
    let mut slot = slot.lock().map_err(|e| e.to_string())?;
    if generation != 0 && generation != slot.generation {
        return Err("That graph layout was replaced".to_string());
    }
    let Some(sim) = slot.sim.as_mut() else {
        return Err("No graph is running".to_string());
    };
    sim.hold = hold.map(|[i, x, y]| (i as usize, x, y));
    Ok(sim_step(sim))
}

pub(crate) fn slot_stop(slot: &Mutex<GraphSlot>, generation: u64) -> Result<(), String> {
    let mut slot = slot.lock().map_err(|e| e.to_string())?;
    if generation == 0 {
        slot.sim = None;
        return Ok(());
    }
    slot.stopped = slot.stopped.max(generation);
    if slot.generation <= generation {
        slot.sim = None;
    }
    Ok(())
}

/// One step of the force-directed layout. Repulsion is the expensive part, so it
/// goes through a spatial hash (a node only ever sees the nine cells around it)
/// and across threads; springs stay serial because they write two nodes at once
/// and would race. Same constants the canvas fallback uses.
pub(crate) fn sim_step(sim: &mut GraphSim) -> GraphTick {
    let n = sim.ids.len();
    if n == 0 {
        sim.alpha = 0.0;
        return GraphTick { positions: vec![], alpha: 0.0 };
    }
    let alpha = sim.alpha.max(GRAPH_ALPHA_FLOOR);
    // A vault of 1,000 notes needs a bigger map than one of 20: repulsion grows
    // with the graph and gravity lets go, or every vault ends up the same blob.
    let rep = GRAPH_REPULSION * (1.0 + n as f64 / GRAPH_REPULSION_NODES);
    let gravity = GRAPH_GRAVITY / (1.0 + n as f64 / GRAPH_GRAVITY_NODES);
    let mut cells: HashMap<(i64, i64), Vec<usize>> = HashMap::with_capacity(n);
    for i in 0..n {
        let key = ((sim.pos[2 * i] / GRAPH_CELL).floor() as i64, (sim.pos[2 * i + 1] / GRAPH_CELL).floor() as i64);
        cells.entry(key).or_default().push(i);
    }
    {
        let GraphSim { pos, vel, edges, anchor, hold, degree, radius, .. } = &mut *sim;
        let cell_of = |x: f64, y: f64| ((x / GRAPH_CELL).floor() as i64, (y / GRAPH_CELL).floor() as i64);
        vel.par_chunks_mut(2).enumerate().for_each(|(i, v)| {
            let x = pos[2 * i];
            let y = pos[2 * i + 1];
            let key = cell_of(x, y);
            let mut fx = 0.0;
            let mut fy = 0.0;
            for dx in -1..=1 {
                for dy in -1..=1 {
                    let Some(group) = cells.get(&(key.0 + dx, key.1 + dy)) else { continue };
                    for &j in group {
                        if j == i {
                            continue;
                        }
                        let mut ddx = x - pos[2 * j];
                        let mut ddy = y - pos[2 * j + 1];
                        let mut d2 = ddx * ddx + ddy * ddy;
                        if d2 > GRAPH_REPULSION_RANGE2 {
                            continue;
                        }
                        if d2 < 1.0 {
                            // Too close to have a direction: push the pair apart along
                            // a fixed line, each its own way. The same push for both
                            // sent two overlapping notes off together at full speed.
                            let away = if i < j { 1.0 } else { -1.0 };
                            d2 = 1.0;
                            ddx = away;
                            ddy = 0.5 * away;
                        }
                        // Room is measured in node sizes, not in a constant: a hub
                        // pushes its neighbours further out than a stub does. Under
                        // the contact distance the push does not wait for alpha,
                        // because a cooled layout must never keep two notes overlapping.
                        let need = (radius[i] + radius[j]) * GRAPH_CONTACT_GAP;
                        let mut f = rep * need * need / 100.0 / d2 * alpha;
                        let d = d2.sqrt();
                        if d < need {
                            f += GRAPH_CONTACT * (need - d);
                        }
                        fx += (ddx / d) * f;
                        fy += (ddy / d) * f;
                    }
                }
            }
            v[0] += fx;
            v[1] += fy;
        });
        for edge in edges.iter() {
            let (a, b) = *edge;
            let dx = pos[2 * b] - pos[2 * a];
            let dy = pos[2 * b + 1] - pos[2 * a + 1];
            let d = (dx * dx + dy * dy).sqrt().max(1.0);
            // A hub with a hundred links must not be dragged by a hundred springs:
            // stiffness follows the less-connected end, and the rest length grows
            // with the busier one so its spokes have room to spread around it.
            let (da, db) = (degree[a], degree[b]);
            let rest = GRAPH_SPRING_REST + GRAPH_REST_PER_DEGREE * (da.max(db) as f64).sqrt();
            let stiff = GRAPH_SPRING / (da.min(db).max(1) as f64);
            let f = ((d - rest) / d) * stiff * alpha;
            vel[2 * a] += dx * f;
            vel[2 * a + 1] += dy * f;
            vel[2 * b] -= dx * f;
            vel[2 * b + 1] -= dy * f;
        }
        let (ax, ay) = *anchor;
        vel.par_chunks_mut(2).zip(pos.par_chunks_mut(2)).for_each(|(v, p)| {
            v[0] += (ax - p[0]) * gravity * alpha;
            v[1] += (ay - p[1]) * gravity * alpha;
            p[0] += v[0].clamp(-GRAPH_VELOCITY_CLAMP, GRAPH_VELOCITY_CLAMP);
            p[1] += v[1].clamp(-GRAPH_VELOCITY_CLAMP, GRAPH_VELOCITY_CLAMP);
            v[0] *= GRAPH_DAMPING;
            v[1] *= GRAPH_DAMPING;
        });
        // Contact relaxation, straight on positions: forces alone leave a cooled
        // layout with notes drawn over each other, and alpha is floor-bound forever.
        // A pair pushed apart can land on a third note, so this sweeps: each pass
        // clears what the last one left behind. Held to the cells the nodes just
        // moved through, so it stays near-linear.
        for _ in 0..GRAPH_RELAX_SWEEPS {
            let mut bins: HashMap<(i64, i64), Vec<usize>> = HashMap::with_capacity(n);
            for i in 0..n {
                bins.entry(cell_of(pos[2 * i], pos[2 * i + 1])).or_default().push(i);
            }
            for i in 0..n {
                let key = cell_of(pos[2 * i], pos[2 * i + 1]);
                let held = hold.map(|(h, _, _)| h) == Some(i);
                for dx in -1..=1 {
                    for dy in -1..=1 {
                        let Some(group) = bins.get(&(key.0 + dx, key.1 + dy)) else {
                            continue;
                        };
                        for &j in group {
                            if j <= i {
                                continue;
                            }
                            let need = (radius[i] + radius[j]) * GRAPH_CONTACT_GAP;
                            let ddx = pos[2 * j] - pos[2 * i];
                            let ddy = pos[2 * j + 1] - pos[2 * i + 1];
                            let d = (ddx * ddx + ddy * ddy).sqrt();
                            if d >= need || d < 1e-6 {
                                continue;
                            }
                            let pushed = (need - d) / 2.0;
                            let other_held = hold.map(|(h, _, _)| h) == Some(j);
                            let share = if held || other_held { pushed * 2.0 } else { pushed };
                            if !held {
                                pos[2 * i] -= ddx / d * share;
                                pos[2 * i + 1] -= ddy / d * share;
                            }
                            if !other_held {
                                pos[2 * j] += ddx / d * share;
                                pos[2 * j + 1] += ddy / d * share;
                            }
                        }
                    }
                }
            }
        }
        if let Some((i, x, y)) = *hold {
            if i < n {
                pos[2 * i] = x;
                pos[2 * i + 1] = y;
                vel[2 * i] = 0.0;
                vel[2 * i + 1] = 0.0;
            }
        }
    }
    sim.alpha = if sim.hold.is_some() {
        (sim.alpha * GRAPH_ALPHA_DECAY).max(GRAPH_DRAG_ALPHA_FLOOR)
    } else {
        sim.alpha * GRAPH_ALPHA_DECAY
    };
    GraphTick { positions: sim.pos.clone(), alpha: sim.alpha }
}

/// Build the layout from ids and flat index pairs. The ceilings are the point:
/// the spatial hash made the old 380-node canvas limit pointless.
pub(crate) fn make_sim(nodes: Vec<String>, edges: Vec<usize>) -> Result<GraphSim, String> {
    if nodes.len() > MAX_GRAPH_NODES {
        return Err(format!("Graph has {} nodes (max {MAX_GRAPH_NODES})", nodes.len()));
    }
    if edges.len() > MAX_GRAPH_EDGES * 2 {
        return Err("Graph has too many edges".to_string());
    }
    let n = nodes.len();
    let mut sim = GraphSim { ids: nodes, vel: vec![0.0; n * 2], alpha: 1.0, ..GraphSim::default() };
    // A spread-out spiral, like the canvas fallback, so switching backends does
    // not jump the layout.
    for i in 0..n {
        let f = i as f64;
        sim.pos.push(f % 7.0 * 8.0 - 24.0 + f.cos() * 60.0);
        sim.pos.push(f % 5.0 * 9.0 - 22.0 + f.sin() * 60.0);
    }
    for pair in edges.chunks(2) {
        if pair.len() == 2 && pair[0] < n && pair[1] < n && pair[0] != pair[1] {
            sim.edges.push((pair[0], pair[1]));
        }
    }
    sim.degree = vec![0; n];
    for &(a, b) in sim.edges.iter() {
        sim.degree[a] += 1;
        sim.degree[b] += 1;
    }
    sim.radius = sim.degree.iter().map(|d| graph_radius(*d)).collect();
    Ok(sim)
}
