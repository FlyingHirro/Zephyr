use super::*;

#[test]
fn task_marker_only_reads_the_leading_checkbox() {
    assert_eq!(task_marker("- [ ] ship"), Some((2, 5, false)));
    assert_eq!(task_marker("  * [x] nested"), Some((4, 7, true)));
    assert_eq!(task_marker("+ [X] plus"), Some((2, 5, true)));
    assert_eq!(task_marker("[ ] bare"), Some((0, 3, false)));
    // A checkbox inside the task's own text is not the marker.
    assert_eq!(task_marker("- [ ] write the literal [ ] marker"), Some((2, 5, false)));
    assert_eq!(task_marker("just prose"), None);
    assert_eq!(task_marker("- ship it"), None);
    assert_eq!(task_marker("- [ ]"), Some((2, 5, false)));
    assert_eq!(task_marker(""), None);
}

#[test]
fn ticking_a_task_leaves_the_rest_of_the_line_alone() {
    assert_eq!(set_task_state("- [ ] ship", true).as_deref(), Some("- [x] ship"));
    assert_eq!(set_task_state("- [X] ship", false).as_deref(), Some("- [ ] ship"));
    // Already in the requested state: the line comes back unchanged.
    assert_eq!(set_task_state("- [x] ship", true).as_deref(), Some("- [x] ship"));
    assert_eq!(
        set_task_state("- [ ] write the literal [ ] marker", true).as_deref(),
        Some("- [x] write the literal [ ] marker")
    );
    assert_eq!(set_task_state("   - [ ] indented  ", true).as_deref(), Some("   - [x] indented  "));
    assert_eq!(set_task_state("just prose", true), None);
    assert_eq!(task_text("- [x] 📅 2026-01-02 Shipped").as_deref(), Some("📅 2026-01-02 Shipped"));
    assert_eq!(task_text("- [ ] write [ ] literally"), Some("write [ ] literally".to_string()));
}

#[test]
fn due_token_moves_replaces_or_clears_without_touching_the_text() {
    assert_eq!(set_due_token("- [ ] Ship", Some("2026-12-11")), "- [ ] Ship 📅 2026-12-11");
    assert_eq!(set_due_token("- [ ] Ship 📅 2026-12-11", Some("2027-01-05")), "- [ ] Ship 📅 2027-01-05");
    assert_eq!(set_due_token("- [ ] Ship 📅 2026-12-11", None), "- [ ] Ship");
    assert_eq!(set_due_token("- [ ] Ship 📅 2026-12-11 later", None), "- [ ] Ship later");
    assert_eq!(set_due_token("- [ ] Ship  📅  2026-12-11", Some("2027-01-05")), "- [ ] Ship  📅  2027-01-05");
    assert_eq!(set_due_token("- [ ] Ship", None), "- [ ] Ship");
    assert_eq!(valid_date("2026-12-1"), None);
    assert_eq!(valid_date("2026-12-11"), Some("2026-12-11".to_string()));
}

#[test]
fn splice_line_keeps_crlf_indentation_and_the_missing_final_newline() {
    let crlf = "- [ ] a\r\n- [ ] b\r\n- [ ] c";
    assert_eq!(line_body(crlf, 2).as_deref(), Some("- [ ] b"));
    assert_eq!(splice_line(crlf, 2, "- [x] b").as_deref(), Some("- [ ] a\r\n- [x] b\r\n- [ ] c"));
    assert_eq!(splice_line("- [ ] a\n", 1, "- [x] a").as_deref(), Some("- [x] a\n"));
    assert_eq!(splice_line("- [ ] a", 1, "- [x] a").as_deref(), Some("- [x] a"));
    assert_eq!(splice_line("- [ ] a", 2, "- [x] a"), None);
}

#[test]
fn a_task_edit_checks_the_version_and_the_text_it_believes_it_sees() {
    let root = temp_vault("task-edit");
    // CRLF, an indented subtask, a trailing space and no final newline:
    // none of that may move when a checkbox or a date changes.
    let note = root.join("Board.md");
    write(&note, "- [ ] Ship 📅 2026-01-02  \r\n  - [ ] write the literal [ ] marker\r\n- [x] Done\r\n- plain prose");
    let state = vault_state(&root);
    let vault = root.canonicalize().unwrap();
    let rev = revision_of(fs::read(&note).unwrap().as_slice());

    // The text the index reports for this line, due token included.
    let flip =
        apply_task_edit_at(&state.store, &vault, &note, 1, Some("Ship 📅 2026-01-02"), Some(&rev), Some(true), None)
            .unwrap();
    assert_eq!(flip.status, "saved");
    assert_eq!(flip.line_text.as_deref(), Some("- [x] Ship 📅 2026-01-02  "));
    assert_eq!(
        fs::read_to_string(&note).unwrap(),
        "- [x] Ship 📅 2026-01-02  \r\n  - [ ] write the literal [ ] marker\r\n- [x] Done\r\n- plain prose"
    );

    // The date moves, and the marker stays as it is.
    let disk = disk_state_at(&note);
    let moved = apply_task_edit_at(
        &state.store,
        &vault,
        &note,
        1,
        None,
        Some(disk.revision.as_str()),
        None,
        Some("2027-03-04"),
    )
    .unwrap();
    assert_eq!(moved.status, "saved");
    assert_eq!(moved.line_text.as_deref(), Some("- [x] Ship 📅 2027-03-04  "));
    let cleared = apply_task_edit_at(&state.store, &vault, &note, 1, None, None, None, Some("")).unwrap();
    assert_eq!(cleared.status, "saved");
    assert_eq!(cleared.line_text.as_deref(), Some("- [x] Ship  "));

    // A line that is not a task, and a line past the end.
    assert_eq!(
        apply_task_edit_at(&state.store, &vault, &note, 4, None, None, Some(true), None).unwrap().status,
        "stale"
    );
    assert_eq!(
        apply_task_edit_at(&state.store, &vault, &note, 9, None, None, Some(true), None).unwrap().status,
        "stale"
    );

    // The text moved under the caller: the line is reported, not rewritten.
    let stale =
        apply_task_edit_at(&state.store, &vault, &note, 1, Some("Ship Zephyr"), None, Some(false), None).unwrap();
    assert_eq!(stale.status, "stale");
    assert_eq!(stale.line_text.as_deref(), Some("- [x] Ship  "));
    // The message shows the line trimmed; line_text keeps the bytes as they are.
    assert_eq!(stale.message.as_deref(), Some("line 1 now reads \"- [x] Ship\""));
    assert_eq!(
        fs::read_to_string(&note).unwrap(),
        "- [x] Ship  \r\n  - [ ] write the literal [ ] marker\r\n- [x] Done\r\n- plain prose"
    );

    // An already-ticked task is untouched, and says so.
    let same = apply_task_edit_at(&state.store, &vault, &note, 3, Some("Done"), None, Some(true), None).unwrap();
    assert_eq!(same.status, "unchanged");
    assert_eq!(same.message, None);

    // A version that is not what the disk holds: conflict, and nothing written.
    let before = fs::read_to_string(&note).unwrap();
    let clash = apply_task_edit_at(
        &state.store,
        &vault,
        &note,
        3,
        Some("Done"),
        Some("v0-0000000000000000-0000000000000000"),
        Some(false),
        None,
    )
    .unwrap();
    assert_eq!(clash.status, "conflict");
    assert_eq!(clash.revision, revision_of(before.as_bytes()));
    assert_eq!(fs::read_to_string(&note).unwrap(), before);
    fs::remove_dir_all(&root).ok();
}
