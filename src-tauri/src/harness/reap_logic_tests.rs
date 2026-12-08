use super::*;

fn row(pid: u32, ppid: u32, args: &str, parent: Option<u32>) -> ProcessSnapshot {
    ProcessSnapshot {
        pid,
        ppid,
        args: args.into(),
        harness_parent: parent,
    }
}

#[test]
fn parse_ps_row_reads_pid_ppid_and_args() {
    let parsed =
        parse_ps_row(" 2436     1 /Users/n/.local/bin/cursor-agent --use-system-ca index.js acp")
            .unwrap();
    assert_eq!(parsed.pid, 2436);
    assert_eq!(parsed.ppid, 1);
    assert!(parsed.args.contains("cursor-agent"));
    assert!(parsed.args.ends_with(" acp") || parsed.args.ends_with("acp"));
    assert_eq!(parsed.harness_parent, None);
}

#[test]
fn parse_ps_row_reads_harness_parent_from_env_tail() {
    let parsed = parse_ps_row(
        " 27129 21504 /Users/n/cursor-agent acp PATH=/usr/bin IRGAT_HARNESS_PARENT=21504 HOME=/tmp",
    )
    .unwrap();
    assert_eq!(parsed.pid, 27129);
    assert_eq!(parsed.ppid, 21504);
    assert_eq!(parsed.harness_parent, Some(21504));
}

#[test]
fn parse_proc_ppid_skips_a_comm_holding_spaces_and_parens() {
    assert_eq!(
        parse_proc_ppid("2436 (cursor-agent) S 1 2436 2436 0 -1"),
        Some(1)
    );
    assert_eq!(
        parse_proc_ppid("2436 (Web Content (x)) S 21504 2436 0 -1"),
        Some(21504)
    );
    assert_eq!(parse_proc_ppid("2436 no-parens S 1"), None);
}

#[test]
fn harness_parent_from_bytes_reads_the_marker() {
    let mut buf = b"PATH=/usr/bin\0".to_vec();
    buf.extend_from_slice(HARNESS_PARENT_ENV.as_bytes());
    buf.extend_from_slice(b"=21504\0HOME=/tmp\0");
    assert_eq!(harness_parent_from_bytes(&buf), Some(21504));
}

#[test]
fn should_reap_marked_child_of_a_dead_parent() {
    let proc = row(
        10,
        1,
        "/Users/n/.local/bin/cursor-agent --use-system-ca index.js acp",
        Some(999),
    );
    assert!(should_reap_process(&proc, 42, |_| false));
    assert!(!should_reap_process(&proc, 42, |_| true));
}

#[test]
fn should_not_reap_our_own_marked_child() {
    let proc = row(10, 42, "/Users/n/.local/bin/cursor-agent acp", Some(42));
    assert!(!should_reap_process(&proc, 42, |_| true));
}

#[test]
fn should_not_reap_a_terminal_program_even_if_marked() {
    assert!(!should_reap_process(
        &row(10, 1, "tmux new -s work", Some(999)),
        42,
        |_| false,
    ));
    assert!(!should_reap_process(
        &row(11, 1, "npm start", Some(999)),
        42,
        |_| false,
    ));
    assert!(!should_reap_process(
        &row(12, 1, "-zsh", Some(999)),
        42,
        |_| false,
    ));
}

#[test]
fn looks_like_harness_argv_accepts_agent_clis_only() {
    assert!(looks_like_harness_argv(
        "/Users/n/.local/bin/cursor-agent --use-system-ca index.js acp"
    ));
    assert!(looks_like_harness_argv(
        "/opt/homebrew/bin/node /Users/n/.local/share/cursor-agent/versions/x/index.js worker-server"
    ));
    assert!(looks_like_harness_argv("/Users/n/.local/bin/claude --help"));
    assert!(looks_like_harness_argv("/Users/n/.local/bin/hermes acp"));
    assert!(looks_like_harness_argv("/Users/n/.local/bin/devin acp"));
    assert!(!looks_like_harness_argv("tmux new -s work"));
    assert!(!looks_like_harness_argv("npm start"));
    assert!(!looks_like_harness_argv(
        "node /Users/n/code/app/node_modules/typescript/lib/tsserver.js"
    ));
}

#[test]
fn parse_ps_pid_command_does_not_treat_the_binary_as_ppid() {
    let (pid, command) = parse_ps_pid_command(
        " 27129 /Users/n/cursor-agent acp PATH=/usr/bin IRGAT_HARNESS_PARENT=21504 HOME=/tmp",
    )
    .unwrap();
    assert_eq!(pid, 27129);
    assert_eq!(harness_parent_from_bytes(command.as_bytes()), Some(21504));
}

#[test]
fn should_reap_legacy_cursor_acp_orphaned_to_launchd() {
    let args = "/Users/n/.local/bin/cursor-agent --use-system-ca /Users/n/index.js acp";
    assert!(should_reap_process(&row(10, 1, args, None), 42, |_| false));
    assert!(!should_reap_process(&row(10, 42, args, None), 42, |_| true));
    assert!(!is_legacy_orphaned_cursor_acp(
        "node /usr/local/bin/typescript-language-server --stdio"
    ));
}
