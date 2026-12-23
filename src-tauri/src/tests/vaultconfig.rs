//! B115: the vault the app remembers between launches. The page may never
//! name a vault, so the remembered path lives in the app's config directory,
//! written by the backend and read back by it — a corrupt or missing file
//! simply means "no vault remembered".

use super::*;

#[test]
fn the_last_vault_round_trips_through_the_config_file() {
    let dir = temp_vault("last-vault");
    let config = dir.join("config");
    let vault = temp_vault("last-vault-target");
    save_last_vault(&config, &vault).unwrap();
    assert_eq!(load_last_vault(&config), Some(vault));
}

#[test]
fn a_corrupt_or_missing_config_answers_no_vault() {
    let dir = temp_vault("last-vault-bad");
    let config = dir.join("config");
    assert_eq!(load_last_vault(&config), None, "no config directory at all");
    fs::create_dir_all(&config).unwrap();
    assert_eq!(load_last_vault(&config), None, "no config file yet");
    fs::write(config.join("zephyr.json"), "not json at all").unwrap();
    assert_eq!(load_last_vault(&config), None, "garbage is not a vault");
    fs::write(config.join("zephyr.json"), "{\"last_vault\": 42}").unwrap();
    assert_eq!(load_last_vault(&config), None, "a number is not a path");
}

#[test]
fn remembering_a_vault_again_replaces_the_first() {
    let dir = temp_vault("last-vault-two");
    let config = dir.join("config");
    let first = temp_vault("last-vault-one");
    let second = temp_vault("last-vault-two-target");
    save_last_vault(&config, &first).unwrap();
    save_last_vault(&config, &second).unwrap();
    assert_eq!(load_last_vault(&config), Some(second));
}
