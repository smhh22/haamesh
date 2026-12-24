//! `hamesh-server` CLI: serve the HTTP API or run local admin commands
//! against the data directory (local accounts and invites, device revocation).

use hamesh_server::config::Config;
use hamesh_server::http;
use hamesh_server::service::{App, DeviceRecord, InviteCreated, InviteRow, UserRow};
use hamesh_server::util::{http_date, now_ms};
use std::io::{self, BufRead, IsTerminal, Write};
use std::process::Stdio;
use std::sync::Arc;

const USAGE: &str = "hamesh-server — optional self-hosted sync server for Hāmesh

Usage:
  hamesh-server [serve]
  hamesh-server admin setup --username NAME [--password-stdin]
  hamesh-server invite create [--username NAME] [--ttl-hours N]
  hamesh-server invite list
  hamesh-server invite revoke <id>
  hamesh-server user list
  hamesh-server user disable <username>
  hamesh-server user enable <username>
  hamesh-server user passwd <username> [--password-stdin]
  hamesh-server device list <username>
  hamesh-server device revoke <username> <device-id|all>
  hamesh-server status

Global options: --data-dir DIR (default ./data), --listen ADDR (serve only)
Environment: HAMESH_DATA_DIR, HAMESH_LISTEN, HAMESH_MAX_OBJECT_BYTES,
  HAMESH_DEFAULT_QUOTA_BYTES, HAMESH_WORKERS, HAMESH_PAIRING_TTL_SECS";

fn fail(message: impl AsRef<str>) -> ! {
    eprintln!("error: {}", message.as_ref());
    std::process::exit(1);
}

fn disable_echo() -> bool {
    #[cfg(unix)]
    {
        std::process::Command::new("stty")
            .arg("-echo")
            .stdin(Stdio::inherit())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        false
    }
}

fn enable_echo() {
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("stty")
            .arg("echo")
            .stdin(Stdio::inherit())
            .status();
    }
}

fn read_line() -> String {
    let mut line = String::new();
    io::stdin()
        .lock()
        .read_line(&mut line)
        .unwrap_or_else(|error| fail(format!("cannot read input: {error}")));
    line.trim_end_matches(['\r', '\n']).to_string()
}

fn read_password(prompt: &str, stdin_mode: bool) -> String {
    if stdin_mode || !io::stdin().is_terminal() {
        let value = read_line();
        if value.is_empty() {
            fail("password is empty");
        }
        return value;
    }
    eprint!("{prompt}");
    let _ = io::stderr().flush();
    let echo_disabled = disable_echo();
    let value = read_line();
    if echo_disabled {
        enable_echo();
    }
    eprintln!();
    if value.is_empty() {
        fail("password is empty");
    }
    value
}

fn prompt_new_password(stdin_mode: bool) -> String {
    let first = read_password("New password: ", stdin_mode);
    if !stdin_mode && io::stdin().is_terminal() {
        let second = read_password("Confirm password: ", false);
        if first != second {
            fail("passwords do not match");
        }
    }
    first
}

fn take_option(args: &[String], name: &str) -> Option<String> {
    let index = args.iter().position(|arg| arg == name)?;
    args.get(index + 1).cloned()
}

fn has_flag(args: &[String], name: &str) -> bool {
    args.iter().any(|arg| arg == name)
}

fn positionals(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut skip_next = false;
    for arg in args {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg == "--username" || arg == "--ttl-hours" || arg == "--data-dir" || arg == "--listen" {
            skip_next = true;
            continue;
        }
        if arg.starts_with("--") {
            continue;
        }
        out.push(arg.clone());
    }
    out
}

fn print_invite(invite: &InviteCreated) {
    println!("invite id: {}", invite.id);
    println!("invite code: {}", invite.code);
    println!("expires: {}", http_date(invite.expires_at));
    match &invite.bound_username {
        Some(name) => println!("username: {name} (bound to this invite)"),
        None => println!("username: chosen by the user when redeeming"),
    }
}

fn print_invites(invites: &[InviteRow]) {
    if invites.is_empty() {
        println!("no invites");
        return;
    }
    let now = now_ms();
    for invite in invites {
        let status = if invite.used_at.is_some() {
            "used"
        } else if invite.expires_at <= now {
            "expired"
        } else {
            "unused"
        };
        println!(
            "{}  {}  bound={}  expires={}  {}",
            invite.id,
            status,
            invite.bound_username.as_deref().unwrap_or("-"),
            http_date(invite.expires_at),
            invite
                .used_at
                .map(|_| format!("used_at={}", http_date(invite.used_at.unwrap_or(0))))
                .unwrap_or_default()
        );
    }
}

fn print_users(users: &[UserRow]) {
    if users.is_empty() {
        println!("no users");
        return;
    }
    for user in users {
        println!(
            "{}  {}  created={}",
            user.username,
            if user.disabled { "disabled" } else { "active" },
            http_date(user.created_at)
        );
    }
}

fn print_devices(devices: &[DeviceRecord]) {
    if devices.is_empty() {
        println!("no devices");
        return;
    }
    for device in devices {
        let state = match device.revoked_at {
            Some(at) => format!("revoked {}", http_date(at)),
            None => "active".to_string(),
        };
        let last_seen = device
            .last_seen_at
            .map(http_date)
            .unwrap_or_else(|| "never".to_string());
        println!(
            "{}  {}  {}  created={}  last_seen={}",
            device.id,
            device.name,
            state,
            http_date(device.created_at),
            last_seen
        );
    }
}

fn open_app(data_dir: Option<String>, listen: Option<String>) -> App {
    let mut config = Config::from_env().unwrap_or_else(|error| fail(error));
    if let Some(dir) = data_dir {
        config.data_dir = dir.into();
    }
    if let Some(value) = listen {
        config.listen = value;
    }
    App::open(config).unwrap_or_else(|error| fail(error))
}

fn main() {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let mut data_dir: Option<String> = None;
    let mut listen: Option<String> = None;
    let mut args: Vec<String> = Vec::new();
    let mut index = 0;
    while index < raw.len() {
        match raw[index].as_str() {
            "--data-dir" => {
                index += 1;
                data_dir = Some(
                    raw.get(index)
                        .cloned()
                        .unwrap_or_else(|| fail("--data-dir needs a value")),
                );
            }
            "--listen" => {
                index += 1;
                listen = Some(
                    raw.get(index)
                        .cloned()
                        .unwrap_or_else(|| fail("--listen needs a value")),
                );
            }
            other => args.push(other.to_string()),
        }
        index += 1;
    }

    let command = args.first().map(String::as_str).unwrap_or("serve");
    let rest: &[String] = if args.is_empty() { &[] } else { &args[1..] };

    match command {
        "help" | "--help" | "-h" => {
            println!("{USAGE}");
        }
        "serve" => {
            let mut config = Config::from_env().unwrap_or_else(|error| fail(error));
            if let Some(dir) = data_dir {
                config.data_dir = dir.into();
            }
            if let Some(value) = listen {
                config.listen = value;
            }
            let app = App::open(config.clone()).unwrap_or_else(|error| fail(error));
            if let Err(error) = app.sweep_blobs() {
                eprintln!("warning: blob sweep failed: {error}");
            }
            match app.prepare_setup_code() {
                Ok(Some(code)) => {
                    println!("Hāmesh server first-run setup code: {code}");
                    println!(
                        "Open http://{}/setup from this machine (or run `hamesh-server admin setup --username <name>`).",
                        display_listen(&config.listen)
                    );
                }
                Ok(None) => {}
                Err(error) => fail(format!("cannot prepare setup code: {}", error.message)),
            }
            println!(
                "Hāmesh server listening on {} (data: {})",
                config.listen,
                config.data_dir.display()
            );
            let handle = http::spawn(Arc::new(app), &config.listen, config.workers)
                .unwrap_or_else(|error| fail(error));
            handle.wait();
        }
        "admin" => {
            let sub = rest.first().map(String::as_str);
            let sub_args = if rest.is_empty() { &[][..] } else { &rest[1..] };
            match sub {
                Some("setup") => {
                    let username = take_option(sub_args, "--username")
                        .or_else(|| positionals(sub_args).into_iter().next())
                        .unwrap_or_else(|| fail("admin setup needs --username NAME"));
                    let stdin_mode = has_flag(sub_args, "--password-stdin");
                    let password = prompt_new_password(stdin_mode);
                    let app = open_app(data_dir, None);
                    match app.cli_admin_setup(&username, &password) {
                        Ok(name) => println!("created first account: {name}"),
                        Err(error) => fail(error),
                    }
                }
                _ => fail("unknown admin command; run `hamesh-server help`"),
            }
        }
        "invite" => {
            let sub = rest.first().map(String::as_str);
            let sub_args = if rest.is_empty() { &[][..] } else { &rest[1..] };
            let app = open_app(data_dir, None);
            match sub {
                Some("create") => {
                    let bound = take_option(sub_args, "--username");
                    let ttl_hours = match take_option(sub_args, "--ttl-hours") {
                        Some(raw) => raw
                            .parse::<u64>()
                            .unwrap_or_else(|_| fail("--ttl-hours must be an integer")),
                        None => 168,
                    };
                    match app.create_invite(bound.as_deref(), ttl_hours) {
                        Ok(invite) => print_invite(&invite),
                        Err(error) => fail(error),
                    }
                }
                Some("list") => match app.list_invites() {
                    Ok(invites) => print_invites(&invites),
                    Err(error) => fail(error),
                },
                Some("revoke") => {
                    let id = positionals(sub_args)
                        .into_iter()
                        .next()
                        .unwrap_or_else(|| fail("invite revoke needs an invite id"));
                    match app.revoke_invite(&id) {
                        Ok(true) => println!("invite revoked"),
                        Ok(false) => fail("invite not found or already used"),
                        Err(error) => fail(error),
                    }
                }
                _ => fail("usage: hamesh-server invite <create|list|revoke>"),
            }
        }
        "user" => {
            let sub = rest.first().map(String::as_str);
            let sub_args = if rest.is_empty() { &[][..] } else { &rest[1..] };
            let app = open_app(data_dir, None);
            match sub {
                Some("list") => match app.list_users() {
                    Ok(users) => print_users(&users),
                    Err(error) => fail(error),
                },
                Some("disable") | Some("enable") => {
                    let username = positionals(sub_args)
                        .into_iter()
                        .next()
                        .unwrap_or_else(|| fail("user disable/enable needs a username"));
                    let disabled = sub == Some("disable");
                    match app.set_user_disabled(&username, disabled) {
                        Ok(()) => println!(
                            "user {username} {}",
                            if disabled {
                                "disabled; all devices revoked"
                            } else {
                                "enabled"
                            }
                        ),
                        Err(error) => fail(error),
                    }
                }
                Some("passwd") => {
                    let username = positionals(sub_args)
                        .into_iter()
                        .next()
                        .unwrap_or_else(|| fail("user passwd needs a username"));
                    let stdin_mode = has_flag(sub_args, "--password-stdin");
                    let password = prompt_new_password(stdin_mode);
                    match app.admin_reset_password(&username, &password) {
                        Ok(()) => println!(
                            "password updated for {username}; all devices revoked. The library key is unchanged: passphrase or recovery key is still required to decrypt."
                        ),
                        Err(error) => fail(error),
                    }
                }
                _ => fail("usage: hamesh-server user <list|disable|enable|passwd>"),
            }
        }
        "device" => {
            let sub = rest.first().map(String::as_str);
            let sub_args = if rest.is_empty() { &[][..] } else { &rest[1..] };
            let app = open_app(data_dir, None);
            match sub {
                Some("list") => {
                    let username = positionals(sub_args)
                        .into_iter()
                        .next()
                        .unwrap_or_else(|| fail("device list needs a username"));
                    match app.admin_devices(&username) {
                        Ok(devices) => print_devices(&devices),
                        Err(error) => fail(error),
                    }
                }
                Some("revoke") => {
                    let positional = positionals(sub_args);
                    let username = positional
                        .first()
                        .cloned()
                        .unwrap_or_else(|| fail("device revoke needs a username"));
                    let target = positional
                        .get(1)
                        .cloned()
                        .unwrap_or_else(|| fail("device revoke needs a device id or `all`"));
                    let device_id = if target == "all" {
                        None
                    } else {
                        Some(target.as_str())
                    };
                    match app.admin_revoke_devices(&username, device_id) {
                        Ok(count) => println!("revoked {count} device(s)"),
                        Err(error) => fail(error),
                    }
                }
                _ => fail("usage: hamesh-server device <list|revoke>"),
            }
        }
        "status" => {
            let app = open_app(data_dir, None);
            match app.status() {
                Ok(status) => {
                    println!("users: {}", status.users);
                    println!("active devices: {}", status.active_devices);
                    println!("objects: {}", status.objects);
                    println!("object bytes: {}", status.object_bytes);
                    println!("unused invites: {}", status.unused_invites);
                    println!("key bundles: {}", status.key_bundles);
                }
                Err(error) => fail(error),
            }
        }
        other => fail(format!(
            "unknown command `{other}`; run `hamesh-server help`"
        )),
    }
}

fn display_listen(listen: &str) -> String {
    if let Some((_, port)) = listen.rsplit_once(':') {
        if listen.starts_with("0.0.0.0:") || listen.starts_with("[::]:") {
            return format!("127.0.0.1:{port}");
        }
    }
    listen.to_string()
}
