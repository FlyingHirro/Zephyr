use super::*;

#[test]
fn graph_layout_spreads_nodes_far_past_the_old_cap() {
    let ids: Vec<String> = (0..900).map(|i| format!("note-{i}")).collect();
    let edges: Vec<usize> = (0..899).flat_map(|i| [i, i + 1]).collect();
    let mut sim = make_sim(ids, edges).expect("sim");
    let first = sim_step(&mut sim);
    assert_eq!(first.positions.len(), 1800);
    assert!(first.positions.iter().all(|v| v.is_finite()));
    for _ in 0..40 {
        sim_step(&mut sim);
    }
    let dist = |a: usize, b: usize| {
        let dx = sim.pos[2 * a] - sim.pos[2 * b];
        let dy = sim.pos[2 * a + 1] - sim.pos[2 * b + 1];
        (dx * dx + dy * dy).sqrt()
    };
    assert!(dist(0, 1) > 20.0, "springs hold a chain apart, not collapsed");
    assert!(dist(0, 800) > 200.0, "repulsion pushes the far end away");
    assert!(sim.alpha < 1.0, "the layout cools");
}

#[test]
fn graph_tick_pins_a_dragged_node() {
    let ids: Vec<String> = (0..6).map(|i| format!("n{i}")).collect();
    let edges: Vec<usize> = (0..5).flat_map(|i| [i, i + 1]).collect();
    let mut sim = make_sim(ids, edges).expect("sim");
    sim.hold = Some((2, 123.0, -45.0));
    let tick = sim_step(&mut sim);
    assert_eq!(tick.positions[4], 123.0);
    assert_eq!(tick.positions[5], -45.0);
    assert!(tick.alpha >= 0.12, "a drag keeps the layout warm");
}

#[test]
fn two_nodes_on_the_same_spot_push_apart_instead_of_flying_off_together() {
    // Two unlinked notes the spiral dropped on (almost) one point: in the
    // Roblox Research vault they ran off together at full speed for a second.
    let mut sim = make_sim(vec!["a".into(), "b".into()], vec![]).expect("sim");
    sim.pos = vec![62.0, 116.4, 62.3, 116.4];
    for _ in 0..10 {
        sim_step(&mut sim);
    }
    let (dx, dy) = (sim.pos[2] - sim.pos[0], sim.pos[3] - sim.pos[1]);
    assert!((dx * dx + dy * dy).sqrt() > 20.0, "they separate: {:?}", sim.pos);
    let mid = ((sim.pos[0] + sim.pos[2]) / 2.0, (sim.pos[1] + sim.pos[3]) / 2.0);
    assert!(
        (mid.0 - 62.15).abs() < 30.0 && (mid.1 - 116.4).abs() < 30.0,
        "the pair stays where it spawned: {:?}",
        sim.pos
    );
}

fn small_sim() -> GraphSim {
    make_sim((0..3).map(|i| format!("n{i}")).collect(), vec![0, 1, 1, 2]).expect("sim")
}

#[test]
fn a_stop_that_overtakes_its_seed_is_not_undone_by_it() {
    let slot = Mutex::new(GraphSlot::default());
    // Page: seed layout 5, then close the graph. The stop is handled first.
    slot_stop(&slot, 5).unwrap();
    assert!(slot_seed(&slot, small_sim(), 5).is_err(), "the closed layout must not start");
    assert!(slot.lock().unwrap().sim.is_none());
    // Opening the graph again is a newer layout, and runs.
    slot_seed(&slot, small_sim(), 6).unwrap();
    assert!(slot_tick(&slot, None, 6).is_ok());
}

#[test]
fn a_tick_for_an_old_layout_does_not_move_the_new_one() {
    let slot = Mutex::new(GraphSlot::default());
    slot_seed(&slot, small_sim(), 7).unwrap();
    slot_seed(&slot, small_sim(), 8).unwrap();
    let before = slot.lock().unwrap().sim.as_ref().unwrap().pos.clone();
    assert!(slot_tick(&slot, None, 7).is_err());
    assert_eq!(slot.lock().unwrap().sim.as_ref().unwrap().pos, before);
    // An older seed arriving late does not replace the newer layout either.
    assert!(slot_seed(&slot, small_sim(), 7).is_err());
    assert_eq!(slot.lock().unwrap().generation, 8);
    // A stop for the old layout leaves the new one running.
    slot_stop(&slot, 7).unwrap();
    assert!(slot_tick(&slot, None, 8).is_ok());
    slot_stop(&slot, 8).unwrap();
    assert!(slot_tick(&slot, None, 8).is_err());
}

#[test]
fn untagged_requests_behave_as_before() {
    let slot = Mutex::new(GraphSlot::default());
    slot_seed(&slot, small_sim(), 0).unwrap();
    assert!(slot_tick(&slot, None, 0).is_ok());
    slot_stop(&slot, 0).unwrap();
    assert!(slot_tick(&slot, None, 0).is_err());
}

#[test]
fn graph_seed_refuses_the_ceiling() {
    let ids: Vec<String> = (0..MAX_GRAPH_NODES + 1).map(|i| format!("n{i}")).collect();
    assert!(make_sim(ids, vec![]).is_err());
}

/// The layout's numbers, one copy of them in tests/fixtures/graph-physics.json,
/// which the page and the dev harness check against the same file.
#[test]
fn the_layout_numbers_match_the_fixture() {
    let fixture: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/graph-physics.json"))
            .unwrap(),
    )
    .unwrap();
    let constants = fixture["constants"].as_object().unwrap();
    let pinned: [(&str, f64); 15] = [
        ("GRAPH_CELL", GRAPH_CELL),
        ("GRAPH_REPULSION", GRAPH_REPULSION),
        ("GRAPH_CONTACT_GAP", GRAPH_CONTACT_GAP),
        ("GRAPH_REPULSION_NODES", GRAPH_REPULSION_NODES),
        ("GRAPH_CONTACT", GRAPH_CONTACT),
        ("GRAPH_SPRING", GRAPH_SPRING),
        ("GRAPH_SPRING_REST", GRAPH_SPRING_REST),
        ("GRAPH_REST_PER_DEGREE", GRAPH_REST_PER_DEGREE),
        ("GRAPH_GRAVITY", GRAPH_GRAVITY),
        ("GRAPH_GRAVITY_NODES", GRAPH_GRAVITY_NODES),
        ("GRAPH_VELOCITY_CLAMP", GRAPH_VELOCITY_CLAMP),
        ("GRAPH_DAMPING", GRAPH_DAMPING),
        ("GRAPH_ALPHA_DECAY", GRAPH_ALPHA_DECAY),
        ("GRAPH_ALPHA_FLOOR", GRAPH_ALPHA_FLOOR),
        ("GRAPH_DRAG_ALPHA_FLOOR", GRAPH_DRAG_ALPHA_FLOOR),
    ];
    for (name, value) in pinned {
        assert_eq!(constants[name].as_f64(), Some(value), "{name} drifted from the fixture");
    }
    assert_eq!(constants["GRAPH_RELAX_SWEEPS"].as_u64(), Some(GRAPH_RELAX_SWEEPS as u64));
    assert_eq!(GRAPH_REPULSION_RANGE2, GRAPH_CELL * GRAPH_CELL);
    assert_eq!(constants["GRAPH_NODE_RADIUS_BASE"].as_f64(), Some(GRAPH_NODE_RADIUS_BASE));
    assert_eq!(constants["GRAPH_NODE_RADIUS_PER_DEGREE"].as_f64(), Some(GRAPH_NODE_RADIUS_PER_DEGREE));
    assert_eq!(constants["GRAPH_NODE_RADIUS_MAX"].as_f64(), Some(GRAPH_NODE_RADIUS_MAX));
    // A note with a hundred neighbours is a hub, and hubs are capped: the page
    // draws the same shape, so the radius is one rule, not two.
    assert_eq!(graph_radius(0), GRAPH_NODE_RADIUS_BASE);
    assert_eq!(graph_radius(1000), GRAPH_NODE_RADIUS_MAX);
    assert!(graph_radius(4) > graph_radius(1), "a better-linked note is a bigger node");
}

/// The crowding cases from the same fixture, run the way the page runs them: the
/// layout freezes when alpha reaches GRAPH_ALPHA_FLOOR, and that frozen map is
/// what the user sees. Before this fix the 300-note case laid 55 pairs of notes
/// on top of each other inside 385 px of map; a 1,200-note vault did it 1,389
/// times inside 542 px.
#[test]
fn a_large_vault_gets_a_map_not_a_knot() {
    let fixture: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/graph-physics.json"))
            .unwrap(),
    )
    .unwrap();
    let gen = fixture["generator"].as_object().unwrap();
    let hubs = gen["hubs"].as_u64().unwrap() as usize;
    let hub_offset = gen["hub_offset"].as_u64().unwrap() as usize;
    let hub_stride = gen["hub_stride"].as_u64().unwrap() as usize;
    let extra_stride = gen["extra_stride"].as_u64().unwrap() as usize;
    let extra_offset = gen["extra_offset"].as_u64().unwrap() as usize;
    let extra_spacing = gen["extra_spacing"].as_u64().unwrap() as usize;
    for case in fixture["cases"].as_array().unwrap() {
        let nodes = case["nodes"].as_u64().unwrap() as usize;
        let spokes = case["spokes"].as_u64().unwrap() as usize;
        let extras = case["extras"].as_u64().unwrap() as usize;
        let mut seen: std::collections::HashSet<(usize, usize)> = std::collections::HashSet::new();
        let mut flat: Vec<usize> = Vec::new();
        for h in 0..hubs {
            for i in 0..spokes {
                let b = (h * hub_offset + i * hub_stride) % nodes;
                if h != b && seen.insert((h.min(b), h.max(b))) {
                    flat.push(h);
                    flat.push(b);
                }
            }
        }
        for i in 0..nodes {
            for k in 0..extras {
                let b = (i * extra_stride + extra_offset + k * extra_spacing) % nodes;
                if i != b && seen.insert((i.min(b), i.max(b))) {
                    flat.push(i);
                    flat.push(b);
                }
            }
        }
        let ids: Vec<String> = (0..nodes).map(|i| format!("n{i}")).collect();
        let mut sim = make_sim(ids, flat).unwrap();
        // Run to the freeze point, not past it: the page stops asking there.
        while sim.alpha > GRAPH_ALPHA_FLOOR {
            sim_step(&mut sim);
        }
        let pos = &sim.pos;
        let cell = 60.0;
        let mut bins: HashMap<(i64, i64), Vec<usize>> = HashMap::with_capacity(nodes);
        for i in 0..nodes {
            bins.entry(((pos[2 * i] / cell).floor() as i64, (pos[2 * i + 1] / cell).floor() as i64))
                .or_default()
                .push(i);
        }
        let mut overlapping = 0usize;
        let mut nearest = f64::MAX;
        for i in 0..nodes {
            let key = ((pos[2 * i] / cell).floor() as i64, (pos[2 * i + 1] / cell).floor() as i64);
            for dx in -2..=2 {
                for dy in -2..=2 {
                    for &j in bins.get(&(key.0 + dx, key.1 + dy)).map(|v| v.as_slice()).unwrap_or(&[]) {
                        if j <= i {
                            continue;
                        }
                        let d = ((pos[2 * i] - pos[2 * j]).powi(2) + (pos[2 * i + 1] - pos[2 * j + 1]).powi(2)).sqrt();
                        nearest = nearest.min(d);
                        if d < sim.radius[i] + sim.radius[j] {
                            overlapping += 1;
                        }
                    }
                }
            }
        }
        let xs: Vec<f64> = pos.iter().step_by(2).copied().collect();
        let ys: Vec<f64> = pos.iter().skip(1).step_by(2).copied().collect();
        let span = |values: &[f64]| values.iter().fold((f64::MAX, f64::MIN), |acc, v| (acc.0.min(*v), acc.1.max(*v)));
        let (x_lo, x_hi) = span(&xs);
        let (y_lo, y_hi) = span(&ys);
        let extent = (x_hi - x_lo).max(y_hi - y_lo);
        let inv = &case["invariants"];
        let was = inv["was"].as_str().unwrap();
        assert!(
            overlapping <= inv["overlapping_pairs_at_most"].as_u64().unwrap() as usize,
            "{}: {overlapping} pairs of notes are drawn on top of each other; before the fix, {was}",
            case["name"]
        );
        assert!(
            nearest >= inv["nearest_neighbour_at_least"].as_f64().unwrap(),
            "{}: nearest neighbour {nearest:.1} px; before the fix, {was}",
            case["name"]
        );
        assert!(
            extent >= inv["extent_at_least"].as_f64().unwrap(),
            "{}: the map is only {extent:.0} px across; before the fix, {was}",
            case["name"]
        );
    }
}

#[test]
fn dense_clusters_stay_separated_when_the_layout_settles() {
    // B142: two clusters whose links stay inside them (a ring each plus a few
    // links between) used to overlap when the layout stopped: the 0.94 decay
    // cooled out after about 62 steps, before the groups had room to separate.
    let mut ids = Vec::new();
    let mut flat = Vec::new();
    for c in 0..2 {
        for i in 0..40 {
            ids.push(format!("c{c}n{i}"));
            flat.push(c * 40 + i);
            flat.push(c * 40 + (i + 1) % 40);
        }
    }
    flat.extend([0, 40, 5, 45, 10, 50, 20, 60]);
    let mut sim = make_sim(ids, flat).expect("sim");
    while sim.alpha > GRAPH_ALPHA_FLOOR {
        sim_step(&mut sim);
    }
    let mut min_inter = f64::MAX;
    for a in 0..40 {
        for b in 40..80 {
            let dx = sim.pos[2 * a] - sim.pos[2 * b];
            let dy = sim.pos[2 * a + 1] - sim.pos[2 * b + 1];
            min_inter = min_inter.min((dx * dx + dy * dy).sqrt());
        }
    }
    let touching = (sim.radius[0] + sim.radius[40]) * GRAPH_CONTACT_GAP;
    assert!(
        min_inter >= touching * 2.0,
        "clusters overlap: closest cross-cluster pair is {min_inter:.1}px; two touching notes need {touching:.1}px"
    );
}
