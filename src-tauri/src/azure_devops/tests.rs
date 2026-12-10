use super::*;
use serde_json::json;

#[test]
fn normalizes_organization_urls() {
    assert_eq!(
        normalize_azure_devops_url("myorg").unwrap(),
        "https://dev.azure.com/myorg"
    );
    assert_eq!(
        normalize_azure_devops_url("https://dev.azure.com/myorg/").unwrap(),
        "https://dev.azure.com/myorg"
    );
    assert_eq!(
        normalize_azure_devops_url("https://myorg.visualstudio.com").unwrap(),
        "https://dev.azure.com/myorg"
    );
    assert_eq!(
        normalize_azure_devops_url("https://dev.azure.com/myorg/_git/repo").unwrap(),
        "https://dev.azure.com/myorg"
    );
    assert_eq!(
        normalize_azure_devops_url("https://tfs.contoso.com:8080/tfs/DefaultCollection").unwrap(),
        "https://tfs.contoso.com:8080/tfs/DefaultCollection"
    );
    assert_eq!(
        normalize_azure_devops_url("https://tfs/tfs/DefaultCollection").unwrap(),
        "https://tfs/tfs/DefaultCollection"
    );
    assert!(normalize_azure_devops_url("").is_err());
    assert!(normalize_azure_devops_url("https://dev.azure.com").is_err());
    assert!(normalize_azure_devops_url("ftp://dev.azure.com/myorg").is_err());
    assert!(normalize_azure_devops_url("http://dev.azure.com/myorg").is_err());
    assert!(normalize_azure_devops_url("https://tfs.contoso.com:abc/tfs/col").is_err());
    assert!(normalize_azure_devops_url("https://user@tfs.contoso.com/tfs/col").is_err());
}

#[test]
fn reads_hosted_remotes() {
    let org = "https://dev.azure.com/acme";
    assert_eq!(
        project_repo_from_remote("https://dev.azure.com/acme/platform/_git/web.git", org)
            .as_deref(),
        Some("platform/web")
    );
    assert_eq!(
        project_repo_from_remote("https://user@dev.azure.com/acme/platform/_git/web", org)
            .as_deref(),
        Some("platform/web")
    );
    assert_eq!(
        project_repo_from_remote("https://acme.visualstudio.com/platform/_git/web.git", org)
            .as_deref(),
        Some("platform/web")
    );
    assert_eq!(
        project_repo_from_remote("git@ssh.dev.azure.com:v3/acme/platform/web", org).as_deref(),
        Some("platform/web")
    );
    assert!(project_repo_from_remote("git@github.com:acme/web.git", org).is_none());
    assert!(
        project_repo_from_remote("https://dev.azure.com/other/platform/_git/web", org).is_none()
    );
}

#[test]
fn parses_pull_request_rows() {
    let rows = json!({ "value": [{
        "pullRequestId": 12,
        "title": "Draft login",
        "status": "active",
        "isDraft": true,
        "creationDate": "2026-09-09T10:00:00Z",
        "createdBy": { "displayName": "Maya", "imageUrl": "https://example.com/maya.png" },
        "reviewers": [{ "displayName": "Ada", "imageUrl": "https://example.com/ada.png" }],
        "_links": { "web": { "href": "https://dev.azure.com/acme/p/_git/r/pullrequest/12" } }
    }]});
    let items = parse_pr_list(&rows, "platform/web", "https://dev.azure.com/acme").unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].kind, "pr");
    assert_eq!(items[0].state, "open");
    assert!(items[0].draft);
    assert_eq!(items[0].assignees.len(), 2);
    assert!(items[0].attention_reason.is_empty());
}

#[test]
fn falls_back_to_repository_url_without_links() {
    let rows = json!({ "value": [{
        "pullRequestId": 12,
        "title": "Login",
        "status": "active",
        "creationDate": "2026-09-09T10:00:00Z",
        "repository": {
            "name": "web",
            "remoteUrl": "https://dev.azure.com/acme/platform/_git/web"
        }
    }]});
    let items = parse_pr_list(&rows, "platform/web", "https://dev.azure.com/acme").unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(
        items[0].url,
        "https://dev.azure.com/acme/platform/_git/web/pullrequest/12"
    );
}

#[test]
fn builds_pr_url_from_request_parts_without_row_links() {
    let rows = json!({ "value": [{
        "pullRequestId": 7,
        "title": "Login",
        "status": "active",
        "creationDate": "2026-09-09T10:00:00Z"
    }]});
    let items = parse_pr_list(&rows, "platform/web", "https://dev.azure.com/acme").unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(
        items[0].url,
        "https://dev.azure.com/acme/platform/_git/web/pullrequest/7"
    );
}

#[test]
fn maps_pull_request_states() {
    assert_eq!(normalize_pr_state("active"), "open");
    assert_eq!(normalize_pr_state("completed"), "merged");
    assert_eq!(normalize_pr_state("abandoned"), "closed");
}

#[test]
fn builds_work_item_queries() {
    let open = wit_wiql(Some("platform"), false, "open");
    assert!(open.contains("[System.TeamProject] = 'platform'"));
    assert!(open.contains("NOT IN"));
    assert!(!open.contains("@me"));
    let assigned = wit_wiql(None, true, "open");
    assert!(assigned.contains("[System.AssignedTo] = @me"));
    let all = wit_wiql(Some("platform"), false, "all");
    assert!(!all.contains("NOT IN"));
}

#[test]
fn parses_work_item_rows() {
    let row = json!({
        "id": 193,
        "fields": {
            "System.Title": "Global inbox",
            "System.State": "Active",
            "System.ChangedDate": "2026-09-12T17:28:00Z",
            "System.Tags": "feature; bug",
            "System.AssignedTo": { "displayName": "Maya" },
            "System.TeamProject": "platform"
        },
        "_links": { "html": { "href": "https://dev.azure.com/acme/_workitems/edit/193" } }
    });
    let item = parse_wit(&row).unwrap();
    assert_eq!(item.kind, "issue");
    assert_eq!(item.number, 193);
    assert_eq!(item.state, "open");
    assert_eq!(item.repo, "platform");
    assert_eq!(item.labels.len(), 2);
    assert_eq!(item.assignees[0].login, "Maya");
}

#[test]
fn parses_pull_request_threads() {
    let value = json!({ "value": [{
        "id": 3,
        "status": "fixed",
        "comments": [
            { "id": 1, "content": "", "author": { "displayName": "Ada" } },
            { "id": 2, "content": "Looks good", "publishedDate": "2026-09-09T10:00:00Z",
              "author": { "displayName": "Ada" }, "isDeleted": false }
        ]
    }]});
    let thread = parse_pr_thread(&value, "https://example.com/pr/9", false).unwrap();
    assert_eq!(thread.comments.len(), 1);
    assert_eq!(thread.comments[0].author, "Ada");
    assert!(thread.comments[0].resolved);
    assert_eq!(thread.comments[0].id, "3-2");
}

#[test]
fn builds_iteration_change_list() {
    let value = json!({ "changeEntries": [
        { "item": { "path": "/src/new.ts", "isFolder": false }, "changeType": "add" },
        { "item": { "path": "/", "isFolder": true }, "changeType": "edit" }
    ]});
    let changes = parse_iteration_change_list(&value);
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].path, "src/new.ts");
    assert_eq!(changes[0].change_type, "add");
}

#[test]
fn parses_git_diff_hunks_and_counts() {
    let output = "diff --git a/src/a.ts b/src/a.ts\n\
        new file mode 100644\n\
        index 0000000..3b18e51\n\
        --- /dev/null\n\
        +++ b/src/a.ts\n\
        @@ -0,0 +1,2 @@\n\
        +one\n\
        +two\n";
    let (additions, deletions, hunks, binary) = parse_git_diff_hunks(output);
    assert_eq!((additions, deletions), (2, 0));
    assert!(hunks.contains("@@ -0,0 +1,2 @@"));
    assert!(hunks.contains("+two"));
    assert!(!binary);

    let binary_output =
        "diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\n";
    let (_, _, _, binary) = parse_git_diff_hunks(binary_output);
    assert!(binary);
}

#[test]
fn builds_unified_hunks_with_git() {
    // git is a hard runtime requirement (remote detection shells out to
    // it), so the test environment is expected to provide it.
    let Some((additions, deletions, hunks)) =
        git_unified_hunks(Some(b"one\ntwo\n"), Some(b"one\nTWO\nthree\n"))
    else {
        panic!("git diff should be available in the test environment");
    };
    assert_eq!((additions, deletions), (2, 1));
    assert!(hunks.contains("@@"));
    assert!(hunks.contains("+TWO"));
    assert!(
        git_unified_hunks(Some(b"same\n"), Some(b"same\n")).is_none(),
        "identical sides produce no hunks"
    );
}

#[test]
fn reads_latest_iteration_commits() {
    let value = json!({ "value": [
        { "id": 1,
          "sourceRefCommit": { "commitId": "aaa" },
          "targetRefCommit": { "commitId": "base1" } },
        { "id": 2,
          "sourceRefCommit": { "commitId": "bbb" },
          "commonRefCommit": { "commitId": "base2" },
          "targetRefCommit": { "commitId": "other" } }
    ]});
    assert_eq!(
        latest_iteration_commits(&value),
        Some((2, "bbb".to_string(), "base2".to_string()))
    );
    assert!(latest_iteration_commits(&json!({ "value": [] })).is_none());
}

#[test]
fn sniffs_json_wrapped_and_binary_content() {
    let wrapped = serde_json::json!({ "content": "hello\n" });
    let raw = serde_json::to_vec(&wrapped).unwrap();
    match sniff_content(&raw) {
        FileContent::Text(bytes) => assert_eq!(bytes, b"hello\n"),
        _ => panic!("expected text content"),
    }
    assert!(matches!(sniff_content(b"a\0b"), FileContent::Binary));
    let truncated = serde_json::to_vec(&serde_json::json!({ "isTruncated": true })).unwrap();
    assert!(matches!(sniff_content(&truncated), FileContent::TooLarge));
}

#[test]
fn parses_boards_comments_with_comment_id() {
    // Real shape of GET {project}/_apis/wit/workitems/{id}/comments.
    let value = json!({
        "count": 2,
        "totalCount": 2,
        "comments": [
            {
                "commentId": 101,
                "text": "First comment",
                "createdDate": "2026-09-10T10:00:00Z",
                "createdBy": { "displayName": "Maya" },
                "url": "https://dev.azure.com/acme/_apis/wit/workItems/193/comments/101"
            },
            {
                "commentId": 102,
                "text": "",
                "createdDate": "2026-09-11T10:00:00Z",
                "createdBy": { "displayName": "Ada" },
                "url": "https://dev.azure.com/acme/_apis/wit/workItems/193/comments/102"
            }
        ]
    });
    let thread = parse_wit_thread(&value, false).unwrap();
    assert_eq!(thread.comments.len(), 1);
    assert_eq!(thread.comments[0].id, "101");
    assert_eq!(thread.comments[0].body, "First comment");
    assert_eq!(thread.comments[0].author, "Maya");
}

#[test]
fn prefers_closed_date_for_pull_requests() {
    let row = json!({
        "pullRequestId": 9,
        "title": "Ship",
        "status": "completed",
        "creationDate": "2026-09-01T10:00:00Z",
        "closedDate": "2026-09-12T10:00:00Z"
    });
    let item = parse_pr(&row, "platform/web", "https://dev.azure.com/acme").unwrap();
    assert_eq!(item.updated_at, "2026-09-12T10:00:00Z");
}

#[test]
fn extracts_wit_project_from_repo() {
    assert_eq!(wit_project("platform").unwrap(), "platform");
    assert_eq!(wit_project("platform/web").unwrap(), "platform");
    assert!(wit_project(" ").is_err());
}

#[test]
fn validates_explicit_project_repos() {
    assert_eq!(validate_repo(" platform/web ").unwrap(), "platform/web");
    assert!(validate_repo("platform").is_err());
    assert!(validate_repo("platform/web/extra").is_err());
}

#[test]
fn decodes_utf8_percent_sequences() {
    assert_eq!(percent_decode("caf%C3%A9"), "café");
    assert_eq!(percent_decode("my%20project"), "my project");
    // Malformed sequences pass through untouched.
    assert_eq!(percent_decode("100%"), "100%");
}
