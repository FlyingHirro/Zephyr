use super::*;

/// Throughput smoke test over a synthetic vault: 1200 notes spread across
/// folders, each with links and tasks. Each measurement is repeated so the
/// printed numbers are a median, not one lucky pass. The bounds are generous
/// so a debug build is never flaky.
#[test]
fn index_and_search_throughput_on_a_large_vault() {
    let root = temp_vault("throughput");
    let notes = 1200usize;
    let mut seed = 12345u64;
    for i in 0..notes {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let target = (seed >> 16) as usize % notes;
        let folder = if i % 7 == 0 { format!("folder{}", i % 5) } else { String::new() };
        let body = (0..12)
            .map(|k| if k % 4 == 0 { format!("line {k} mentions zephyr") } else { format!("plain line {k}") })
            .collect::<Vec<_>>()
            .join("\n");
        write(
            &root.join(folder).join(format!("note{i}.md")),
            &format!("# Note {i}\n{body}\n[[note{target}]]\n- [ ] task {i}\n- [x] done {i}\n"),
        );
    }

    let median = |runs: &mut Vec<u64>| {
        runs.sort_unstable();
        runs[runs.len() / 2]
    };

    // Cold rebuilds: the walk every vault-open pays for.
    let state = AppState::default();
    let mut cold = Vec::new();
    for _ in 0..3 {
        let started = Instant::now();
        let index = index_for(&root, &state.store, true).unwrap();
        assert_eq!(index.stats.notes, notes);
        assert_eq!(index.stats.tasks, notes * 2);
        assert!(index.stats.edges > 0);
        cold.push(started.elapsed().as_millis() as u64);
    }
    // Warm hits: freshness probe + cached clone, what typing actually costs.
    let mut warm = Vec::new();
    for _ in 0..5 {
        let started = Instant::now();
        let index = index_for(&root, &state.store, false).unwrap();
        assert_eq!(index.stats.notes, notes);
        warm.push(started.elapsed().as_millis() as u64);
    }
    let mut search = Vec::new();
    for _ in 0..3 {
        let started = Instant::now();
        let hits = search_in(&root, "zephyr").unwrap_or_else(|e| panic!("search failed: {e}"));
        assert_eq!(hits.results.len(), MAX_SEARCH_FILES);
        assert!(hits.results.iter().all(|h| h.matches.len() <= MAX_MATCHES_PER_FILE));
        search.push(started.elapsed().as_millis() as u64);
    }

    let index_ms = median(&mut cold);
    let cache_ms = median(&mut warm);
    let search_ms = median(&mut search);
    println!(
        "throughput over {notes} notes (median of 3): rebuild {index_ms}ms ({}..{}ms), cached refresh {cache_ms}ms ({}..{}ms), search {search_ms}ms ({}..{}ms)",
        cold.iter().min().unwrap(), cold.iter().max().unwrap(),
        warm.iter().min().unwrap(), warm.iter().max().unwrap(),
        search.iter().min().unwrap(), search.iter().max().unwrap()
    );
    assert!(index_ms < 1500, "index took {index_ms}ms");
    assert!(search_ms < 1500, "search took {search_ms}ms");
    fs::remove_dir_all(&root).ok();
}

/// A command without `async` runs on the main thread in Tauri 2 (the macro
/// calls it inline from the IPC handler), so while it works the window cannot
/// paint or take input. Measured at 10,000 notes: 112 ms for the index rebuild
/// every autosave asks for, 30 ms for table metadata, 16 ms per search. These
/// read or compute and never write, so they run on the thread pool instead;
/// writes and the close handshake stay in order on the main thread.
#[test]
fn heavy_commands_stay_off_the_main_thread() {
    let source = [
        include_str!("../commands/notes.rs"),
        include_str!("../commands/vault.rs"),
        include_str!("../commands/canvas.rs"),
        include_str!("../commands/attachments.rs"),
        include_str!("../commands/graph.rs"),
    ]
    .concat();
    for name in [
        "list_dir",
        "read_file",
        "search_files",
        "vault_index",
        "get_backlinks",
        "read_canvas",
        "list_canvas",
        "get_folder_metadata",
        "read_asset",
        "graph_seed",
        "graph_tick",
    ] {
        let wanted = format!("#[tauri::command(async)]\npub fn {name}(");
        assert!(source.contains(&wanted), "{name} must be #[tauri::command(async)]");
    }
}

/// B135: every save used to sync its file and its folder on the main thread -
/// with slow syncs simulated at 1 s each, a real window froze about 2 s per
/// autosave. The writes now run on the command pool like the heavy reads.
/// Ordering stays sound: the save engine keeps at most one write in flight per
/// document ("Ctrl+S and a timer can never queue a second write of the same
/// file", core/documents.js), different files share no order, and the storage
/// gate still checks the revision and swaps under one lock.
#[test]
fn write_commands_stay_off_the_main_thread() {
    let source = [
        include_str!("../commands/notes.rs"),
        include_str!("../commands/canvas.rs"),
        include_str!("../commands/attachments.rs"),
        include_str!("../commands/tasks.rs"),
        include_str!("../commands/journal.rs"),
    ]
    .concat();
    for name in [
        "write_file",
        "create_file",
        "delete_file",
        "create_folder",
        "move_path",
        "rename_folder",
        "rename_note",
        "create_canvas",
        "save_canvas",
        "save_attachment",
        "apply_task_edit",
        "journal_save",
        "journal_discard",
    ] {
        let wanted = format!("#[tauri::command(async)]\npub fn {name}(");
        assert!(source.contains(&wanted), "{name} must be #[tauri::command(async)]");
    }
}

/// Native backend numbers for a generated vault (dev/bench/make_vault.py), not
/// part of the normal run:
///
///   ZEPHYR_BENCH_VAULT=/path/to/vault cargo test --release --lib -- --ignored --nocapture bench_vault_at_scale
///
/// Prints one `zephyr-bench:` JSON line (dev/bench/run.py collects it). It writes
/// and then removes one note, `Bench scratch.md`, to time what a save costs.
#[test]
#[ignore]
fn bench_vault_at_scale() {
    let Ok(dir) = std::env::var("ZEPHYR_BENCH_VAULT") else {
        println!("set ZEPHYR_BENCH_VAULT to a vault made by dev/bench/make_vault.py");
        return;
    };
    let root = PathBuf::from(dir);
    let runs: usize = std::env::var("ZEPHYR_BENCH_RUNS").ok().and_then(|r| r.parse().ok()).unwrap_or(5);
    let ms = |t: Instant| t.elapsed().as_secs_f64() * 1000.0;
    let summary = |mut v: Vec<f64>| {
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
        serde_json::json!({ "median": v[v.len() / 2], "min": v[0], "max": v[v.len() - 1], "runs": v.len() })
    };
    let state = AppState::default();
    *state.store.watched.lock().unwrap() = Some((root.clone(), now_ms()));
    let scratch = root.join("Bench scratch.md");
    fs::write(&scratch, "# Scratch\n").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));

    let mut cold = Vec::new();
    let mut notes = 0;
    for _ in 0..runs {
        let t = Instant::now();
        let index = index_for(&root, &state.store, true).unwrap();
        cold.push(ms(t));
        notes = index.stats.notes;
    }
    let mut cached = Vec::new();
    for _ in 0..runs {
        let t = Instant::now();
        index_for(&root, &state.store, false).unwrap();
        cached.push(ms(t));
    }
    // What one save costs the index: the write logs its path, and the next
    // request reads that note again and patches the links it gained or lost.
    let scanned_at = index_for(&root, &state.store, false).unwrap().scan_started_ms;
    let mut after_save = Vec::new();
    for k in 0..runs {
        let links = if k % 2 == 0 { "[[Note 1]] [[Nowhere]] #bench" } else { "[[Note 2]]" };
        fs::write(&scratch, format!("# Scratch\n\nedit {k} links {links}\n- [ ] task {k}\n")).unwrap();
        mark_path_changed(&state.store.changes, &scratch);
        let t = Instant::now();
        let index = index_for(&root, &state.store, false).unwrap();
        after_save.push(ms(t));
        assert_eq!(index.scan_started_ms, scanned_at, "a save was applied by a full scan");
    }
    // A new note changes what bare links resolve to: the index is assembled again
    // from the notes it holds, reading only the new one.
    let mut after_create = Vec::new();
    for k in 0..runs {
        let path = root.join(format!("Bench new {k}.md"));
        fs::write(&path, "new [[Note 3]]\n").unwrap();
        mark_path_changed(&state.store.changes, &path);
        let t = Instant::now();
        let index = index_for(&root, &state.store, false).unwrap();
        after_create.push(ms(t));
        assert_eq!(index.scan_started_ms, scanned_at, "a new note was indexed by a full scan");
    }
    let index = index_for(&root, &state.store, false).unwrap();
    let mut metadata = Vec::new();
    for _ in 0..runs {
        let t = Instant::now();
        let rows = build_metadata(&root, &index);
        metadata.push(ms(t));
        assert!(!rows.is_empty() || notes == 0);
    }
    let mut search_common = Vec::new();
    let mut search_rare = Vec::new();
    for _ in 0..runs {
        let t = Instant::now();
        search_in(&root, "zephyr").unwrap();
        search_common.push(ms(t));
        let t = Instant::now();
        search_in(&root, "no such phrase anywhere").unwrap();
        search_rare.push(ms(t));
    }
    fs::remove_file(&scratch).ok();
    for k in 0..runs {
        fs::remove_file(root.join(format!("Bench new {k}.md"))).ok();
    }
    // Peak resident memory of this process (Linux), the closest native number
    // to "what does indexing this vault cost".
    let peak_kb = fs::read_to_string("/proc/self/status").ok().and_then(|s| {
        s.lines()
            .find(|l| l.starts_with("VmHWM:"))
            .and_then(|l| l.split_whitespace().nth(1).and_then(|v| v.parse::<u64>().ok()))
    });
    let report = serde_json::json!({
        "vault": root.display().to_string(),
        "notes": notes,
        "build": if cfg!(debug_assertions) { "debug" } else { "release" },
        "threads": rayon::current_num_threads(),
        "index_cold_ms": summary(cold),
        "index_cached_ms": summary(cached),
        "index_after_one_save_ms": summary(after_save),
        "index_after_new_note_ms": summary(after_create),
        "metadata_build_ms": summary(metadata),
        "search_common_ms": summary(search_common),
        "search_rare_ms": summary(search_rare),
        "peak_rss_kb": peak_kb,
    });
    println!("zephyr-bench: {report}");
}
