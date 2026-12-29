use super::*;

#[test]
fn base64_round_trips_every_length() {
    for len in 0..200 {
        let bytes: Vec<u8> = (0..len).map(|i| (i * 7 + 13) as u8).collect();
        assert_eq!(base64_decode(&base64_encode(&bytes)).expect("decoded"), bytes);
    }
    assert!(base64_decode("!!!! not base64").is_err());
    assert!(base64_decode("AAAAB").is_err(), "a lone leftover nibble is not base64");
}

#[test]
fn attachments_land_beside_the_note_and_read_back() {
    let root = temp_vault("attach");
    write(&root.join("Projects/Beta.md"), "# Beta\n");
    let note = root.join("Projects/Beta.md");
    let png: Vec<u8> = [0x89u8, 80, 78, 71, 13, 10, 26, 10].into_iter().chain(0..40u8).collect();
    let saved = save_attachment_at(&note, "screenshot 2026?!png", &png).expect("saved");
    assert_eq!(saved.mime, "image/png");
    assert_eq!(saved.bytes, png.len());
    assert!(saved.rel.starts_with(".attachments/"));
    let file = PathBuf::from(&saved.path);
    assert_eq!(file.parent().unwrap(), note.parent().unwrap().join(".attachments"));
    let name = file.file_name().unwrap().to_string_lossy().to_string();
    assert!(name.ends_with(".png") && !name.contains(' ') && !name.contains('?'));
    let stamp = timestamp_stamp();
    assert!(name.len() > stamp.len(), "names are timestamped: {name}");
    assert_eq!(name[..10], stamp[..10], "stamped with today at least");
    let asset = read_asset_at(&file).expect("asset");
    assert_eq!(asset.mime, "image/png");
    assert_eq!(base64_decode(&asset.data).expect("decoded"), png);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn an_attachment_never_overwrites_a_file_already_there() {
    let root = temp_vault("attach-unique");
    let dir = root.join(".attachments");
    write(&dir.join("shot.png"), "first");
    write(&dir.join("shot-1.png"), "second");
    let made = create_unique(&dir, "shot.png", b"third").expect("created");
    assert_eq!(made, dir.join("shot-2.png"), "the extension stays last");
    assert_eq!(fs::read(&made).unwrap(), b"third");
    assert_eq!(fs::read_to_string(dir.join("shot.png")).unwrap(), "first");
    assert_eq!(fs::read_to_string(dir.join("shot-1.png")).unwrap(), "second");
    // No extension: the counter is simply appended.
    write(&dir.join("blob"), "x");
    assert_eq!(create_unique(&dir, "blob", b"y").unwrap(), dir.join("blob-1"));
    // A dotfile's dot is not an extension separator.
    write(&dir.join(".hidden"), "x");
    assert_eq!(create_unique(&dir, ".hidden", b"y").unwrap(), dir.join(".hidden-1"));
    fs::remove_dir_all(&root).ok();
}

#[test]
fn attachments_are_bounded_and_named_sensibly() {
    let root = temp_vault("bounds");
    write(&root.join("Alpha.md"), "# Alpha\n");
    let note = root.join("Alpha.md");
    assert!(save_attachment_at(&note, "x.png", &[]).is_err());
    assert!(save_attachment_at(&note, "x.png", &vec![0u8; MAX_ATTACHMENT_BYTES + 1]).is_err());
    assert_eq!(safe_attachment_name("../../evil/../a b.png", "image/png"), "a-b.png");
    assert_eq!(safe_attachment_name("no-extension", "image/webp"), "no-extension.webp");
    assert_eq!(safe_attachment_name("!!!", "image/png"), "paste.png");
    assert!(read_asset_at(&root.join("missing.png")).is_err());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn timestamp_stamp_is_shaped_like_a_date() {
    let stamp = timestamp_stamp();
    let parts: Vec<&str> = stamp.split('-').collect();
    assert_eq!(parts.len(), 4, "{stamp}");
    assert!(parts.iter().all(|p| p.chars().all(|c| c.is_ascii_digit())));
    assert_eq!(parts[0].len(), 4);
    assert_eq!(parts[3].len(), 6);
}

#[test]
fn an_embedded_picture_is_found_near_first_and_then_anywhere() {
    let root = temp_vault("find-asset");
    let note = root.join("Work/Plan.md");
    write(&note, "![[a.png]]");
    let find = |name: &str| find_asset_at(&root, &note, name);
    write(&root.join("Pictures/Deep/a.png"), "x");
    write(&root.join(".trash/b.png"), "x");
    assert_eq!(find("A.PNG"), Some(root.join("Pictures/Deep/a.png")));
    assert_eq!(find("Deep/a.png"), Some(root.join("Pictures/Deep/a.png")));
    write(&root.join("a.png"), "x");
    assert_eq!(find("a.png"), Some(root.join("a.png")));
    write(&root.join("Work/.attachments/a.png"), "x");
    assert_eq!(find("a.png"), Some(root.join("Work/.attachments/a.png")));
    for none in ["b.png", "../a.png", "Plan.md", "", "ep/a.png"] {
        assert_eq!(find(none), None, "{none:?}");
    }
}
