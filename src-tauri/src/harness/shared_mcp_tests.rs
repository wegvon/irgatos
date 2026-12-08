use super::opencode_shared_mcp;
use crate::shared_mcp::LaunchSpec;

#[test]
fn opencode_gets_shared_servers_as_local_commands() {
    assert!(opencode_shared_mcp(&[]).is_none());
    let content = opencode_shared_mcp(&[LaunchSpec {
        name: "executor".into(),
        command: "/A/Irgatos".into(),
        args: vec!["mcp-bridge".into(), "id1".into()],
        env: vec![("IRGAT_MCP_TOKEN".into(), "t".into())],
    }])
    .unwrap();
    let value: serde_json::Value = serde_json::from_str(&content).unwrap();
    assert_eq!(
        value["mcp"]["executor"],
        serde_json::json!({
            "type": "local",
            "command": ["/A/Irgatos", "mcp-bridge", "id1"],
            "environment": {"IRGAT_MCP_TOKEN": "t"}
        })
    );
}
