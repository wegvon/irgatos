use super::*;

fn args(words: &[&str]) -> Vec<String> {
    words.iter().map(|w| w.to_string()).collect()
}

#[test]
fn reads_go_through_and_changes_do_not() {
    let coolify = tool("coolify").unwrap();
    assert!(refusal(coolify, &args(&["app", "list", "--format", "json"])).is_none());
    assert!(refusal(coolify, &args(&["deploy", "list"])).is_none());
    assert!(refusal(coolify, &args(&["app", "logs", "abc"])).is_none());
    assert!(refusal(coolify, &args(&["app", "restart", "abc"])).is_some());
    assert!(refusal(coolify, &args(&["app", "env", "list", "abc"])).is_some());
    assert!(refusal(coolify, &args(&["deploy", "uuid", "abc"])).is_some());
    assert!(refusal(coolify, &args(&["app", "list", "-s"])).is_some());
    assert!(refusal(coolify, &args(&["app", "list", "--token=x"])).is_some());
    assert!(refusal(coolify, &args(&["server", "add"])).is_some());

    let stripe = tool("stripe").unwrap();
    assert!(refusal(
        stripe,
        &args(&["charges", "list", "--limit", "5", "--live"])
    )
    .is_none());
    assert!(refusal(stripe, &args(&["get", "/v1/balance"])).is_none());
    assert!(refusal(stripe, &args(&["refunds", "create", "--charge", "ch_1"])).is_some());
    assert!(refusal(stripe, &args(&["post", "/v1/refunds"])).is_some());
    assert!(refusal(stripe, &args(&["get", "/v1/charges", "-d", "x=1"])).is_some());
    assert!(refusal(stripe, &args(&["config", "--list"])).is_some());

    let treg = tool("treg").unwrap();
    assert!(refusal(treg, &args(&["balance", "--json"])).is_none());
    assert!(refusal(treg, &args(&["catalog", "search", "send sms"])).is_none());
    assert!(refusal(treg, &args(&["call", "openai/chat"])).is_some());
    assert!(refusal(treg, &args(&["scan"])).is_some());

    let gh = tool("gh").unwrap();
    assert!(refusal(gh, &args(&["run", "list"])).is_none());
    assert!(refusal(gh, &args(&["pr", "checks", "12"])).is_none());
    assert!(refusal(gh, &args(&["pr", "merge", "12"])).is_some());
    assert!(refusal(gh, &args(&["api", "repos/x/y"])).is_some());

    let cloudflared = tool("cloudflared").unwrap();
    assert!(refusal(cloudflared, &args(&["tunnel", "list"])).is_none());
    assert!(refusal(cloudflared, &args(&["tunnel", "token", "x"])).is_some());

    let dokploy = tool("dokploy").unwrap();
    assert!(refusal(dokploy, &args(&["project", "list"])).is_none());
    assert!(refusal(dokploy, &args(&["application", "deploy"])).is_some());
    assert!(refusal(dokploy, &args(&["whatever"])).is_some());
    assert!(refusal(dokploy, &args(&["--help"])).is_none());
}

#[test]
fn line_breaks_and_long_commands_are_refused() {
    let gh = tool("gh").unwrap();
    assert!(refusal(gh, &args(&["pr", "list\nrm -rf"])).is_some());
    let many: Vec<String> = (0..40).map(|_| "list".to_string()).collect();
    assert!(refusal(gh, &many).is_some());
}

#[test]
fn ssh_hosts_cannot_be_options() {
    assert!(ssh_host_ok("prod-1"));
    assert!(ssh_host_ok("root@10.0.0.5"));
    assert!(!ssh_host_ok("-oProxyCommand=evil"));
    assert!(!ssh_host_ok("host;rm"));
    assert!(!ssh_host_ok("a b"));
    assert!(!ssh_host_ok(""));
}

#[test]
fn reads_certificate_end_dates() {
    // 2027-01-05 12:00:00 UTC
    assert_eq!(
        parse_not_after("notAfter=Jan  5 12:00:00 2027 GMT\n"),
        Some(1_799_150_400)
    );
    assert_eq!(
        parse_not_after("notAfter=Feb 29 00:00:00 2028 GMT"),
        Some(1_835_395_200)
    );
    assert_eq!(parse_not_after("nothing"), None);
}

#[test]
fn check_targets_take_bare_hosts() {
    let (url, host, port, https) = check_target("idealhosting.net").unwrap();
    assert_eq!(url, "https://idealhosting.net/");
    assert_eq!(
        (host.as_str(), port, https),
        ("idealhosting.net", 443, true)
    );
    let (_, _, port, https) = check_target("http://panel.example.com:8000/x").unwrap();
    assert_eq!((port, https), (8000, false));
    assert!(check_target("file:///etc/passwd").is_err());
}

#[test]
fn cf_reads_what_its_own_list_calls_a_read() {
    let reads = cf_reads(
        r#"{"commands":[
        {"fullPath":["zones","list"],"category":"read","httpMethod":"GET"},
        {"fullPath":["dns","records","list"],"category":"read","httpMethod":"GET"},
        {"fullPath":["dns","records","create"],"category":"create","httpMethod":"POST"},
        {"fullPath":["dns","records","delete"],"category":"delete","httpMethod":"DELETE"},
        {"fullPath":["dns","records","export"],"category":"action","httpMethod":"GET"},
        {"fullPath":["radar","http","summary"],"category":"action","httpMethod":"GET"},
        {"fullPath":["tunnels","token","get"],"category":"read","httpMethod":"GET"},
        {"fullPath":["kv","keys","list"],"category":"read","httpMethod":"GET"},
        {"fullPath":["stream","keys","list"],"category":"read","httpMethod":"GET"},
        {"fullPath":["auth","whoami"],"category":"read"},
        {"fullPath":["deploy"],"category":"action"}
        ]}"#,
    );
    let is = |list: &[&str]| cf_access(&args(list), &reads);
    assert_eq!(
        is(&["zones", "list", "--name", "example.com"]),
        Access::Read
    );
    assert_eq!(
        is(&["dns", "records", "list", "--zone", "example.com"]),
        Access::Read
    );
    assert_eq!(is(&["radar", "http", "summary"]), Access::Read);
    assert_eq!(is(&["kv", "keys", "list"]), Access::Read);
    assert_eq!(is(&["auth", "whoami"]), Access::Read);
    assert_eq!(is(&["dns", "records", "create", "--help"]), Access::Read);
    assert_eq!(
        is(&[
            "dns",
            "records",
            "create",
            "--zone",
            "example.com",
            "--body",
            "{}"
        ]),
        Access::Write("create".into())
    );
    // A read word after a change, or behind a flag, does not make it a read.
    assert!(matches!(
        is(&["dns", "records", "delete", "list", "--force"]),
        Access::Write(_)
    ));
    assert!(matches!(
        is(&["--profile", "x", "zones", "list"]),
        Access::Write(_)
    ));
    assert!(matches!(
        is(&["dns", "records", "export"]),
        Access::Write(_)
    ));
    assert!(matches!(
        is(&["tunnels", "token", "get", "t"]),
        Access::Write(_)
    ));
    assert!(matches!(is(&["stream", "keys", "list"]), Access::Write(_)));
    assert!(matches!(is(&["deploy"]), Access::Write(_)));
    assert!(matches!(is(&["brand", "new", "thing"]), Access::Write(_)));
    // With no list to go by, everything asks first.
    assert!(matches!(
        cf_access(&args(&["zones", "list"]), &CfReads::new()),
        Access::Write(_)
    ));

    let cf = tool(CF).unwrap();
    for never in [
        &["dev"][..],
        &["auth", "login"],
        &["tunnels", "run", "t"],
        &["access", "curl", "x"],
    ] {
        assert!(access(cf, &args(never)).is_err(), "{never:?}");
    }
}

#[test]
fn cloudflare_tools_get_the_terminal_sign_in() {
    assert!(terminal_sign_in("wrangler").contains(&"CLOUDFLARE_API_TOKEN"));
    assert!(terminal_sign_in("cloudflared").contains(&"CLOUDFLARE_ACCOUNT_ID"));
    assert!(terminal_sign_in("stripe").is_empty());
}

#[test]
fn cloudflare_changes_wait_for_approval() {
    let wrangler = tool("wrangler").unwrap();
    assert_eq!(
        access(wrangler, &args(&["deployments", "list"])),
        Ok(Access::Read)
    );
    assert_eq!(access(wrangler, &args(&["whoami"])), Ok(Access::Read));
    assert_eq!(
        access(wrangler, &args(&["deploy", "--help"])),
        Ok(Access::Read)
    );
    assert_eq!(
        access(wrangler, &args(&["deploy", "--env", "dev"])),
        Ok(Access::Write("deploy".into()))
    );
    assert_eq!(
        access(wrangler, &args(&["secret", "put", "API_KEY"])),
        Ok(Access::Write("secret".into()))
    );
    assert_eq!(
        access(
            wrangler,
            &args(&["d1", "execute", "db", "--command", "select 1"])
        ),
        Ok(Access::Write("execute".into()))
    );
    assert!(matches!(
        access(wrangler, &args(&["r2", "object", "delete", "b/k"])),
        Ok(Access::Write(_))
    ));
    assert!(matches!(
        access(wrangler, &args(&["types"])),
        Ok(Access::Write(_))
    ));
    assert!(access(wrangler, &args(&["dev"])).is_err());
    assert!(access(wrangler, &args(&["pages", "dev", "./dist"])).is_err());
    assert!(access(wrangler, &args(&["tail", "worker"])).is_err());
    assert!(access(wrangler, &args(&["login"])).is_err());
    assert!(access(wrangler, &args(&["deploy", "--remote-binding-token=x"])).is_err());

    let cloudflared = tool("cloudflared").unwrap();
    assert_eq!(
        access(cloudflared, &args(&["tunnel", "list"])),
        Ok(Access::Read)
    );
    assert!(matches!(
        access(
            cloudflared,
            &args(&["tunnel", "route", "dns", "t", "a.example.com"])
        ),
        Ok(Access::Write(_))
    ));
    assert!(matches!(
        access(cloudflared, &args(&["tunnel", "token", "t"])),
        Ok(Access::Write(_))
    ));
    assert!(access(cloudflared, &args(&["tunnel", "run", "t"])).is_err());
    assert!(access(cloudflared, &args(&["service", "install"])).is_err());

    // Tools without approvals still refuse every change.
    let stripe = tool("stripe").unwrap();
    assert!(access(stripe, &args(&["refunds", "create"])).is_err());
}

#[test]
fn approvals_go_once_or_for_the_chat() {
    let wrangler = tool("wrangler").unwrap();
    let deploy = command_key(wrangler, &args(&["deploy"]), None);
    let other = command_key(wrangler, &args(&["delete"]), None);
    let mut approvals = Approvals::default();

    let Gate::Ask { approval_id } = gate(&mut approvals, "chat-1", wrangler, &deploy) else {
        panic!("a first change asks")
    };
    // A retry while the card is open reuses it.
    let Gate::Ask { approval_id: again } = gate(&mut approvals, "chat-1", wrangler, &deploy) else {
        panic!("still waiting")
    };
    assert_eq!(approval_id, again);
    let answer = |id: &str, session: &str, answer: &str| ToolApprovalInput {
        approval_id: id.into(),
        session_id: session.into(),
        answer: answer.into(),
    };
    // Another chat cannot answer it.
    assert!(approve_core(&mut approvals, &answer(&approval_id, "chat-2", "once")).is_err());
    approve_core(&mut approvals, &answer(&approval_id, "chat-1", "once")).unwrap();
    assert!(matches!(
        gate(&mut approvals, "chat-1", wrangler, &deploy),
        Gate::Go
    ));
    // Once means once, and only for that command.
    assert!(matches!(
        gate(&mut approvals, "chat-1", wrangler, &deploy),
        Gate::Ask { .. }
    ));
    let Gate::Ask {
        approval_id: delete_id,
    } = gate(&mut approvals, "chat-1", wrangler, &other)
    else {
        panic!("another command asks")
    };
    approve_core(&mut approvals, &answer(&delete_id, "chat-1", "chat")).unwrap();
    assert!(matches!(
        gate(&mut approvals, "chat-1", wrangler, &other),
        Gate::Go
    ));
    assert!(matches!(
        gate(&mut approvals, "chat-1", wrangler, &deploy),
        Gate::Go
    ));
    assert!(matches!(
        gate(&mut approvals, "chat-2", wrangler, &deploy),
        Gate::Ask { .. }
    ));
    let cloudflared = tool("cloudflared").unwrap();
    let tunnel = command_key(cloudflared, &args(&["tunnel", "delete", "t"]), None);
    assert!(matches!(
        gate(&mut approvals, "chat-1", cloudflared, &tunnel),
        Gate::Ask { .. }
    ));
    // A denied card is closed.
    let Gate::Ask {
        approval_id: denied,
    } = gate(&mut approvals, "chat-3", wrangler, &deploy)
    else {
        panic!("asks")
    };
    approve_core(&mut approvals, &answer(&denied, "chat-3", "deny")).unwrap();
    assert!(approve_core(&mut approvals, &answer(&denied, "chat-3", "once")).is_err());
    // The stdin value is part of what was approved.
    assert_ne!(
        command_key(wrangler, &args(&["secret", "put", "K"]), Some("a")),
        command_key(wrangler, &args(&["secret", "put", "K"]), Some("b"))
    );
}

#[test]
fn the_card_shows_the_command_as_typed() {
    let wrangler = tool("wrangler").unwrap();
    assert_eq!(
        shown(
            wrangler,
            &args(&["d1", "execute", "db", "--command", "select 'x'"])
        ),
        "wrangler d1 execute db --command 'select '\\''x'\\'''"
    );
    assert_eq!(shown(wrangler, &args(&["deploy"])), "wrangler deploy");
}

#[test]
fn every_tool_example_is_a_read() {
    // cf reads by the list it ships, which a test machine may not have.
    for tool in TOOLS.iter().filter(|tool| tool.id != CF) {
        let example = args(tool.example);
        assert!(
            refusal(tool, &example).is_none(),
            "{} example refused",
            tool.id
        );
    }
}

/// `CF_COMMANDS_JSON=<cf>/dist/_meta/commands.json cargo test -- --ignored real_cf`
#[test]
#[ignore]
fn real_cf_list_is_understood() {
    let json = std::fs::read_to_string(std::env::var("CF_COMMANDS_JSON").unwrap()).unwrap();
    let reads = cf_reads(&json);
    assert!(reads.len() > 500, "{}", reads.len());
    let cf = tool(CF).unwrap();
    assert_eq!(cf_access(&args(cf.example), &reads), Access::Read);
    assert_eq!(
        cf_access(
            &args(&["dns", "records", "list", "--zone", "a.com"]),
            &reads
        ),
        Access::Read
    );
    assert_eq!(cf_access(&args(cf.check), &reads), Access::Read);
    assert!(matches!(
        cf_access(&args(&["dns", "records", "delete", "x"]), &reads),
        Access::Write(_)
    ));
    assert!(matches!(
        cf_access(&args(&["tunnels", "token", "get", "x"]), &reads),
        Access::Write(_)
    ));
    assert!(matches!(
        cf_access(&args(&["cache", "purge"]), &reads),
        Access::Write(_)
    ));
}
