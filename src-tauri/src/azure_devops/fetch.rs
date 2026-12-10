use super::*;

pub(super) fn azure_list_prs_for(
    config: &AzureDevOpsConfig,
    project: &str,
    repo_name: &str,
    assigned_user_id: Option<&str>,
    state: &str,
    limit: u32,
) -> Result<Vec<AzureDevOpsWorkItem>, String> {
    let repo = format!("{project}/{repo_name}");
    let reviewer = assigned_user_id.map(str::trim).filter(|id| !id.is_empty());
    if state.trim().eq_ignore_ascii_case("all") {
        let mut active = azure_fetch_prs(
            config,
            project,
            repo_name,
            &repo,
            "active",
            limit * 2,
            reviewer,
        )?;
        let mut completed = azure_fetch_prs(
            config,
            project,
            repo_name,
            &repo,
            "completed",
            limit * 2,
            reviewer,
        )?;
        // Abandoned PRs surface through the "all" view too, like closed GitHub PRs.
        let mut abandoned = azure_fetch_prs(
            config,
            project,
            repo_name,
            &repo,
            "abandoned",
            limit * 2,
            reviewer,
        )?;
        let mut items = Vec::new();
        items.append(&mut active);
        items.append(&mut completed);
        items.append(&mut abandoned);
        items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        items.truncate(limit as usize);
        return Ok(items);
    }
    azure_fetch_prs(config, project, repo_name, &repo, "active", limit, reviewer)
}

pub(super) fn azure_fetch_prs(
    config: &AzureDevOpsConfig,
    project: &str,
    repo_name: &str,
    repo: &str,
    status: &str,
    limit: u32,
    reviewer_id: Option<&str>,
) -> Result<Vec<AzureDevOpsWorkItem>, String> {
    let reviewer = reviewer_id
        .map(|id| format!("&searchCriteria.reviewerId={}", encode_segment(id)))
        .unwrap_or_default();
    let path = format!(
        "/{}/_apis/git/repositories/{}/pullrequests?searchCriteria.status={}{}&$top={}&api-version={}",
        encode_segment(project),
        encode_segment(repo_name),
        status,
        reviewer,
        limit.clamp(1, 100),
        API_VERSION
    );
    let response = azure_get(config, &path)?;
    parse_pr_list(&response.value, repo, &config.url)
}

pub(super) fn azure_list_pr_reviews_for(
    config: &AzureDevOpsConfig,
    limit: u32,
) -> Result<Vec<AzureDevOpsWorkItem>, String> {
    let user_id = azure_current_user_id(config)?;
    let path = format!(
        "/_apis/git/pullrequests?searchCriteria.status=active&searchCriteria.reviewerId={}&$top={}&api-version={}",
        encode_segment(&user_id),
        limit.clamp(1, 100),
        API_VERSION
    );
    let response = azure_get(config, &path)?;
    let rows = response
        .value
        .get("value")
        .and_then(Value::as_array)
        .ok_or_else(|| "Azure DevOps did not return pull requests".to_string())?;
    let mut items = Vec::new();
    for row in rows {
        let (project, repo_name) = pr_repo_parts(row);
        let repo = match (project, repo_name) {
            (Some(project), Some(repo_name)) => format!("{project}/{repo_name}"),
            _ => continue,
        };
        if let Some(mut item) = parse_pr(row, &repo, &config.url) {
            if item.attention_reason.is_empty() {
                item.attention_reason = "review_requested".into();
            }
            items.push(item);
        }
    }
    Ok(items)
}

// ---- Work items (Boards) ----

pub(super) fn azure_list_wit_for(
    config: &AzureDevOpsConfig,
    project: Option<&str>,
    assigned_to_me: bool,
    state: &str,
    limit: u32,
) -> Result<Vec<AzureDevOpsWorkItem>, String> {
    let limit = limit.clamp(1, 100);
    let wiql = wit_wiql(project, assigned_to_me, state);
    let ids = azure_query_wit_ids(config, &wiql, limit)?;
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    azure_fetch_wit_batch(config, &ids)
}

pub(super) fn wit_wiql(project: Option<&str>, assigned_to_me: bool, state: &str) -> String {
    let mut query = String::from("SELECT [System.Id] FROM WorkItems WHERE ");
    let mut clauses: Vec<String> = Vec::new();
    if let Some(project) = project.map(str::trim).filter(|p| !p.is_empty()) {
        clauses.push(format!(
            "[System.TeamProject] = '{}'",
            project.replace('\'', "''")
        ));
    }
    if assigned_to_me {
        clauses.push("[System.AssignedTo] = @me".into());
    }
    if !state.trim().eq_ignore_ascii_case("all") {
        clauses.push("[System.State] NOT IN ('Closed', 'Done', 'Removed')".into());
    }
    if clauses.is_empty() {
        clauses.push("[System.Id] > 0".into());
    }
    query.push_str(&clauses.join(" AND "));
    query.push_str(" ORDER BY [System.ChangedDate] DESC");
    query
}

pub(super) fn azure_query_wit_ids(
    config: &AzureDevOpsConfig,
    wiql: &str,
    limit: u32,
) -> Result<Vec<i64>, String> {
    let path = format!("/_apis/wit/wiql?$top={limit}&api-version={API_VERSION}");
    let response = azure_post_json(config, &path, json!({ "query": wiql }))?;
    let relations = response
        .value
        .get("workItems")
        .and_then(Value::as_array)
        .ok_or_else(|| "Azure DevOps did not return work items".to_string())?;
    Ok(relations
        .iter()
        .filter_map(|row| row.get("id").and_then(Value::as_i64))
        .filter(|id| *id > 0)
        .take(limit as usize)
        .collect())
}

pub(super) fn azure_fetch_wit_batch(
    config: &AzureDevOpsConfig,
    ids: &[i64],
) -> Result<Vec<AzureDevOpsWorkItem>, String> {
    let joined = ids
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let fields = [
        "System.Id",
        "System.Title",
        "System.State",
        "System.ChangedDate",
        "System.CreatedDate",
        "System.AssignedTo",
        "System.Tags",
        "System.TeamProject",
    ]
    .join(",");
    let path = format!(
        "/_apis/wit/workitems?ids={joined}&fields={fields}&$expand=relations&api-version={API_VERSION}"
    );
    let response = azure_get(config, &path)?;
    let rows = response
        .value
        .get("value")
        .and_then(Value::as_array)
        .ok_or_else(|| "Azure DevOps did not return work items".to_string())?;
    let mut items: Vec<AzureDevOpsWorkItem> = rows.iter().filter_map(parse_wit).collect();
    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(items)
}
