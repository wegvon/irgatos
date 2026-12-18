use tauri::Manager;

mod account_identity;
mod antigravity_usage;
mod artifacts;
mod automations;
mod azure_devops;
mod browser;
mod browser_agent;
mod browser_picker;
mod chat_background;
mod chat_semantic;
mod check_command;
mod checkpoint;
mod code_graph;
mod codex_irgat_store;
mod commit_guard;
mod computer_use;
mod control;
pub mod control_cli;
mod cursor_store;
mod cursor_usage;
mod data_backup;
mod dev_environment;
mod devin_config;
mod devin_usage;
mod diagnostics;
mod duty;
mod external_claude;
mod external_editor;
mod feed;
mod free_chat;
mod fs;
mod goals;
mod gitlab;
mod habit_webhook;
mod handoff_transcript;
mod harness;
mod harness_updates;
mod ideas;
mod inbox_media;
mod irgat;
#[cfg(target_os = "macos")]
mod irgat_chat;
mod irgat_groups;
mod irgat_scope;
#[cfg(target_os = "macos")]
mod island;
mod irgat_transcript;
mod jira;
mod jsonc;
mod kanban;
mod kept;
mod lightpanda;
mod local_engine;
mod agent_chrome;
mod linear;
mod link_preview;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
mod macos_background;
mod mac_tools;
mod mail;
mod mcp;
mod memory_bear;
mod menu;
mod net_guard;
mod notes;
mod notifications;
mod opened_files;
mod pasteboard;
mod pi_usage;
mod project_logo;
mod pty;
#[cfg(target_os = "macos")]
mod quick_composer;
mod rate_limits;
mod reminders;
mod apple_reminders;
mod remote;
mod remote_browser;
mod remote_copy;
mod remote_deploy;
mod remote_ssh;
mod search;
mod secrets;
mod self_update;
mod semantic_index;
mod send_guard;
mod service_status;
mod session_snapshots;
mod session_store;
pub mod shared_mcp;
mod skills;
pub mod ssh_askpass;
mod state_file;
mod sys_info;
mod system_health;
mod team_portal;
#[cfg(target_os = "macos")]
mod trackpad_zoom;
#[cfg(target_os = "windows")]
mod tray;
mod untrusted_text;
mod voice;
mod web_access;
mod web_push;
mod window;
mod window_transfer;
#[cfg(windows)]
mod windows;
mod worktree_lifecycle;
mod worktrees;

// Phase 1 seam: spawn / kill harness children per Irgatos thread.
// Adapters own the protocol; this host only supervises processes.

/// Project directory for new sessions — prefer cwd, else home.
#[tauri::command]
fn default_cwd() -> String {
    if let Ok(cwd) = std::env::current_dir() {
        return fs::path_to_js(&cwd);
    }
    dirs_home()
        .map(|home| fs::path_to_js(std::path::Path::new(&home)))
        .unwrap_or_else(|| "~".into())
}

#[tauri::command]
fn home_dir() -> String {
    dirs_home()
        .map(|home| fs::path_to_js(std::path::Path::new(&home)))
        .unwrap_or_else(|| "~".into())
}

pub(crate) struct PasswdIdentity {
    pub home: String,
    pub user: String,
    pub shell: String,
}

pub(crate) fn dirs_home() -> Option<String> {
    #[cfg(windows)]
    let keys = ["USERPROFILE", "HOME"];
    #[cfg(not(windows))]
    let keys = ["HOME", "USERPROFILE"];
    for key in keys {
        if let Some(home) = std::env::var_os(key) {
            let home = home.to_string_lossy().into_owned();
            if !home.is_empty() {
                return Some(home);
            }
        }
    }
    match (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
        (Ok(drive), Ok(path)) if !drive.is_empty() && !path.is_empty() => {
            Some(format!("{drive}{path}"))
        }
        _ => passwd_identity().map(|id| id.home),
    }
}

/// Hide the console window that Windows allocates for GUI-spawned children.
pub(crate) fn hide_window_console(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(WINDOWS_BACKGROUND_CREATION_FLAGS);
    }
    let _ = cmd;
}

#[cfg(windows)]
const WINDOWS_BACKGROUND_CREATION_FLAGS: u32 = 0x0800_0000; // CREATE_NO_WINDOW

#[cfg(all(test, windows))]
mod background_command_tests {
    use super::*;

    #[test]
    fn background_commands_keep_piped_output_and_exit_status() {
        assert_eq!(WINDOWS_BACKGROUND_CREATION_FLAGS, 0x0800_0000);

        let mut cmd = std::process::Command::new("cmd.exe");
        cmd.args(["/D", "/C", "(echo stdout)&(echo stderr 1>&2)&exit /b 7"]);
        hide_window_console(&mut cmd);

        let output = cmd.output().expect("background command should run");
        assert_eq!(output.status.code(), Some(7));
        assert!(String::from_utf8_lossy(&output.stdout).contains("stdout"));
        assert!(String::from_utf8_lossy(&output.stderr).contains("stderr"));
    }
}

/// Finder-launched .app bundles often omit HOME/USER/SHELL. Fall back to the
/// passwd database so harness CLIs still find `~/.fx` and the login keychain.
pub(crate) fn passwd_identity() -> Option<PasswdIdentity> {
    #[cfg(unix)]
    {
        let uid = unsafe { libc::getuid() };
        let mut buf = vec![0u8; 4096];
        let mut pwd = unsafe { std::mem::zeroed::<libc::passwd>() };
        let mut result = std::ptr::null_mut::<libc::passwd>();
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                &mut pwd,
                buf.as_mut_ptr() as *mut libc::c_char,
                buf.len(),
                &mut result,
            )
        };
        if rc != 0 || result.is_null() {
            return None;
        }
        unsafe {
            let user = std::ffi::CStr::from_ptr(pwd.pw_name)
                .to_string_lossy()
                .into_owned();
            let home = std::ffi::CStr::from_ptr(pwd.pw_dir)
                .to_string_lossy()
                .into_owned();
            let shell = std::ffi::CStr::from_ptr(pwd.pw_shell)
                .to_string_lossy()
                .into_owned();
            if user.is_empty() || home.is_empty() {
                return None;
            }
            Some(PasswdIdentity { home, user, shell })
        }
    }
    #[cfg(not(unix))]
    {
        None
    }
}

#[tauri::command]
fn set_traffic_lights_visible(
    #[allow(unused_variables)] window: tauri::WebviewWindow,
    #[allow(unused_variables)] visible: bool,
) {
    #[cfg(target_os = "macos")]
    macos::set_visible(&window, visible);
}

#[tauri::command]
fn set_window_background_blur(
    #[allow(unused_variables)] window: tauri::WebviewWindow,
    #[allow(unused_variables)] radius: u8,
) {
    #[cfg(target_os = "macos")]
    macos::set_background_blur_radius(&window, radius);
}

#[tauri::command]
fn set_dock_badge(
    #[allow(unused_variables)] window: tauri::WebviewWindow,
    #[allow(unused_variables)] count: u32,
) {
    #[cfg(target_os = "macos")]
    macos::set_window_badge(&window, count);
}

#[tauri::command]
fn set_trackpad_zoom_enabled(
    #[allow(unused_variables)] window: tauri::WebviewWindow,
    #[allow(unused_variables)] enabled: bool,
) {
    #[cfg(target_os = "macos")]
    trackpad_zoom::set_enabled(&window, enabled);
}

// Async so the window is built off the main thread. Building it from a sync
// command deadlocks WebView2 on Windows and leaves the new window blank.
#[tauri::command]
async fn open_new_window(app: tauri::AppHandle) -> Result<(), String> {
    window::open_new_window(&app)
}

fn should_request_quit(code: Option<i32>) -> bool {
    code.is_some() || cfg!(any(target_os = "linux", target_os = "windows"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "macos")]
    macos::register_spellcheck_default();
    #[cfg(windows)]
    windows::initialize().expect("Failed to initialize Windows process safety");
    let builder = tauri::Builder::default();
    // Closing to the tray leaves the process running without a taskbar entry,
    // so a second launch must reopen it instead of starting another instance.
    // Registered first so the duplicate exits before any setup runs.
    #[cfg(target_os = "windows")]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        let _ = window::show_hidden_or_open_new(app);
        opened_files::open(app, opened_files::from_args(argv, Some(cwd.as_str())));
    }));
    let app = builder
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_filter(window::is_workspace_window)
                .build(),
        )
        .register_uri_scheme_protocol(artifacts::HTML_SCHEME, |ctx, request| {
            artifacts::serve_html(ctx.app_handle(), &request)
        })
        .manage(harness::HarnessHost::new())
        .manage(lightpanda::LightpandaHost::default())
        .manage(pty::PtyHost::new())
        .manage(remote::RemoteConnections::default())
        .manage(remote_deploy::DeployRuns::default())
        .manage(local_engine::LocalEngine::default())
        .manage(window_transfer::WindowTransferState::new())
        .setup(|app| {
            // macOS hands files over as an Opened event instead.
            #[cfg(not(target_os = "macos"))]
            opened_files::queue_launch_args();
            harness::reap_orphaned_harness_processes();
            harness::sweep_unclaimed_kept(app.handle());
            session_store::init(app.handle())?;
            automations::init(app.handle());
            duty::init(app.handle());
            data_backup::init(app.handle());
            control::init(app.handle())?;
            secrets::init(app.handle());
            handoff_transcript::clear();
            commit_guard::init(app.handle());
            local_engine::init(app.handle());
            shared_mcp::init(app.handle())?;
            web_access::init(app.handle())?;
            team_portal::init(app.handle());
            reminders::init(app.handle());
            apple_reminders::init(app.handle());
            feed::init(app.handle());
            mail::init(app.handle());
            checkpoint::init(app.handle())?;
            menu::install(app.handle())?;
            #[cfg(target_os = "windows")]
            tray::install(app.handle())?;
            #[cfg(target_os = "macos")]
            {
                quick_composer::init(app.handle())?;
                irgat_chat::init(app.handle())?;
                app.manage(island::IslandState::default());
                macos::install_dock_menu(app.handle());
                if let Some(window) = app.get_webview_window("main") {
                    macos::install(&window);
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_decorations(false);
                    let _ = window.set_shadow(true);
                }
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            menu::dispatch(app, event.id().as_ref());
        })
        .invoke_handler(tauri::generate_handler![
            remote::remote_machines,
            remote::remote_connect,
            remote::remote_disconnect,
            remote::remote_rename,
            remote::remote_request,
            remote::remote_events_open,
            remote::remote_events_close,
            remote::remote_ssh_begin,
            remote::remote_ssh_reconnect,
            remote::remote_ssh_poll,
            remote::remote_ssh_answer,
            remote::remote_ssh_cancel,
            remote_copy::remote_copy_inspect,
            remote_copy::remote_copy_project,
            remote_browser::remote_browser_run,
            remote_deploy::remote_deploy_config_get,
            remote_deploy::remote_deploy_config_set,
            remote_deploy::remote_deploy_link,
            remote_deploy::remote_deploy_link_save,
            remote_deploy::remote_sync_local_repo,
            remote_deploy::local_status::remote_local_git_status,
            remote_deploy::remote_deploy_run,
            remote_deploy::remote_deploy_cancel,
            diagnostics::app_diagnostics,
            duty::duty_status,
            system_health::system_health,
            data_backup::create_data_backup,
            data_backup::list_data_backups,
            local_engine::local_engine_status,
            local_engine::local_engine_set_enabled,
            local_engine::local_engine_request,
            local_engine::local_engine_events_open,
            local_engine::local_engine_events_close,
            control::control_enable,
            control::control_disable,
            control::control_reply,
            control::control_save,
            control::control_load,
            control::control_scopes,
            control::control_write_path,
            control::control_attach_worker,
            control::control_authorize_turn,
            control::control_turn_finished,
            control::control_release_session,
            control::app_cli_path,
            default_cwd,
            home_dir,
            free_chat::free_chat_scratch_dir,
            notifications::notification_permission,
            notifications::request_notification_permission,
            notifications::show_notification,
            notifications::retire_notification,
            notifications::open_notification_settings,
            voice::voice_status,
            voice::voice_request_access,
            voice::voice_start,
            voice::voice_stop,
            voice::voice_cancel,
            voice::voice_set_cloud_key,
            voice::voice_live_key_status,
            voice::voice_set_live_key,
            voice::voice_live_key,
            voice::voice_live_token,
            voice::voice_summarize,
            voice::next_prompt_suggest,
            voice::voice_open_privacy_settings,
            voice::voice_speak,
            voice::voice_stop_speaking,
            voice::voice_speech_parts,
            voice::voice_synthesize,
            voice::zonos::zonos_voice_get,
            voice::zonos::zonos_voice_import,
            voice::zonos::zonos_voice_clear,
            voice::zonos::zonos_voice_save,
            voice::voice_relay_start,
            voice::voice_relay_chunk,
            voice::voice_relay_finish,
            reminders::reminder_list,
            reminders::reminder_set,
            reminders::reminder_clear,
            reminders::reminder_configure,
            reminders::reminder_take_open,
            reminders::reminder_register_window,
            reminders::reminder_open,
            apple_reminders::apple_reminders_status,
            apple_reminders::apple_reminders_request_access,
            apple_reminders::apple_reminders_open_settings,
            apple_reminders::apple_reminders_lists,
            apple_reminders::apple_reminders_create_list,
            apple_reminders::apple_reminders_list,
            apple_reminders::apple_reminders_create,
            apple_reminders::apple_reminders_update,
            apple_reminders::apple_reminders_delete,
            apple_reminders::apple_reminders_save_settings,
            apple_reminders::apple_reminders_sync_now,
            apple_reminders::apple_reminders_route,
            automations::automations_list,
            automations::automations_upsert,
            automations::automations_delete,
            automations::automation_runs_list,
            automations::automation_runs_adopt,
            automations::automation_run_start,
            automations::automation_run_now,
            automations::automations_claim_due,
            automations::automations_claim_event,
            automations::automation_run_update,
            external_editor::list_external_editors,
            external_editor::open_in_external_editor,
            fs::resolve_project_location,
            fs::open_path_with_default_app,
            fs::list_dir,
            fs::list_project_files,
            fs::git_diff_stats,
            fs::git_diff_index,
            fs::git_diff_files,
            fs::git_file_diff,
            fs::git_history,
            fs::git_commit_files,
            fs::git_commit_file_diff,
            fs::git_stage_file,
            fs::git_stage_contents,
            fs::git_unstage_file,
            fs::git_discard_file,
            fs::git_discard_all,
            fs::git_stage_all,
            fs::git_unstage_all,
            fs::git_commit,
            fs::git_locate_files,
            fs::git_head_message,
            fs::git_staged_context,
            fs::git_push,
            fs::commit_push::git_commit_push_check,
            fs::commit_push::git_commit_push_stage,
            fs::commit_push::git_commit_push_commit,
            fs::commit_push::git_commit_push_push,
            fs::commit_push::git_commit_push_rebase,
            fs::git_pull,
            fs::git_sync,
            fs::git_range_context,
            fs::git_worktree_review_diff,
            fs::git_pr_status,
            fs::git_pr_create,
            fs::git_github_status,
            fs::git_github_viewer,
            fs::git_github_recent_comments,
            fs::git_github_pr_create_for_repo,
            fs::github_irgat_star_status,
            fs::github_star_irgat,
            fs::git_github_repo,
            fs::git_github_repositories,
            fs::git_github_work_item,
            fs::git_github_work_items,
            fs::git_github_work_item_details,
            fs::git_github_work_item_thread,
            fs::git_github_work_item_comment,
            fs::git_github_pr_action,
            fs::git_github_pr_diff,
            fs::git_github_pr_checks,
            fs::git_github_check_details,
            inbox_media::fetch_inbox_media,
            gitlab::gitlab_status,
            gitlab::gitlab_set_config,
            gitlab::gitlab_repo,
            gitlab::gitlab_list_work_items,
            gitlab::gitlab_list_todos,
            gitlab::gitlab_work_item_details,
            gitlab::gitlab_work_item_thread,
            gitlab::gitlab_work_item_comment,
            gitlab::gitlab_mr_diff,
            azure_devops::azure_devops_status,
            azure_devops::azure_devops_set_config,
            azure_devops::azure_devops_repo,
            azure_devops::azure_devops_list_work_items,
            azure_devops::azure_devops_list_todos,
            azure_devops::azure_devops_work_item_details,
            azure_devops::azure_devops_work_item_thread,
            azure_devops::azure_devops_work_item_comment,
            azure_devops::azure_devops_mr_diff,
            linear::linear_status,
            linear::linear_set_token,
            linear::linear_list_teams,
            linear::linear_list_issues,
            linear::linear_issue_details,
            linear::linear_issue_thread,
            linear::linear_issue_comment,
            jira::jira_status,
            jira::jira_set_config,
            jira::jira_list_projects,
            jira::jira_list_issues,
            jira::jira_issue_details,
            jira::jira_issue_thread,
            jira::jira_issue_comment,
            link_preview::fetch_link_preview,
            browser::browser_prepare,
            browser::browser_chrome_profiles,
            browser::browser_import_chrome_profile,
            browser_picker::browser_picker_start,
            browser_picker::browser_picker_stop,
            browser_picker::browser_picker_poll,
            browser_picker::browser_capture,
            browser::browser_open,
            browser::browser_set_bounds,
            browser::browser_action,
            browser::browser_close,
            browser::browser_trust_cert,
            browser::browser_untrust_cert,
            browser::browser_trusted_certs,
            browser::browser_favicon,
            browser_agent::browser_set_agent_view,
            browser_agent::browser_set_agent_hold,
            browser_agent::browser_agent_reply,
            browser_agent::browser_page_excerpt,
            browser_agent::agent_browser_settings,
            mac_tools::mac_tools_status,
            mac_tools::tools_approve,
            commit_guard::commit_guard_set,
            browser_agent::agent_browser_set_surface,
            browser_agent::agent_browser_open_chrome,
            browser_agent::agent_browser_close_chrome,
            fs::git_branches,
            fs::git_checkout,
            fs::git_create_branch,
            fs::git_stash,
            worktrees::git_worktrees,
            worktrees::git_worktree_create,
            worktree_lifecycle::worktree_settings,
            worktree_lifecycle::worktree_settings_save,
            worktree_lifecycle::worktree_port,
            worktree_lifecycle::worktree_setup_status,
            worktree_lifecycle::worktree_setup_run,
            worktree_lifecycle::worktree_setup_trust,
            worktree_lifecycle::worktree_prepare_worker,
            check_command::check_command_run,
            check_command::check_command_cancel,
            habit_webhook::habit_webhook_sync,
            dev_environment::dev_environment_status,
            worktrees::git_orchestration_worktree_create,
            worktrees::git_worktree_rename_branch,
            worktrees::git_worktree_check_remove,
            worktrees::git_worktree_remove,
            worktrees::git_orchestration_worktree_remove,
            worktrees::git_orchestration_branch_remove,
            fs::create_path,
            fs::rename_path,
            fs::delete_path,
            fs::copy_path,
            fs::move_path,
            fs::reveal_path,
            pasteboard::clipboard_file_paths,
            pasteboard::clipboard_image,
            pasteboard::copy_file_to_clipboard,
            fs::clone_repo,
            fs::read_file_preview,
            fs::stat_files,
            fs::inspect_paths,
            fs::read_file_base64,
            fs::read_binary_file,
            fs::allow_video_stream,
            fs::write_attachment,
            handoff_transcript::write_handoff_transcript,
            fs::save_generated_image,
            fs::delete_generated_images,
            fs::read_text_file,
            fs::omp_session_interjections,
            fs::omp_active_assistant_texts,
            fs::claude_shell_commands,
            fs::claude_fork_transcript,
            fs::write_text_file,
            goals::goals_load,
            goals::goals_save,
            skills::list_skills,
            search::search_project,
            search::cancel_project_search,
            memory_bear::memory_bear_settings,
            memory_bear::memory_bear_save_settings,
            memory_bear::memory_bear_test,
            memory_bear::memory_bear_recall,
            memory_bear::memory_bear_ingest,
            memory_bear::memory_bear_forget_irgat,
            semantic_index::semantic_index_settings,
            semantic_index::semantic_index_save_settings,
            semantic_index::semantic_index_status,
            semantic_index::semantic_index_build,
            semantic_index::semantic_index_cancel,
            semantic_index::semantic_index_remove,
            semantic_index::semantic_index_available,
            semantic_index::semantic_code_search,
            code_graph::code_graph_env_status,
            code_graph::code_graph_install,
            code_graph::code_graph_settings,
            code_graph::code_graph_save_settings,
            code_graph::code_graph_status,
            code_graph::code_graph_build,
            code_graph::code_graph_cancel,
            code_graph::code_graph_remove,
            code_graph::code_graph_mcp_spec,
            code_graph::code_graph_summary,
            code_graph::code_graph_open_in_browser,
            code_graph::code_graph_prepare_view,
            chat_semantic::chat_semantic_warm,
            chat_semantic::chat_semantic_search,
            feed::feed_overview,
            secrets::browser_fill_one_password,
            secrets::secrets_save,
            secrets::secrets_list,
            secrets::secrets_keep_for_chat,
            secrets::secrets_revoke,
            secrets::secrets_update,
            secrets::secrets_approve,
            secrets::secrets_audit,
            feed::feed_save_interest,
            feed::feed_remove_interest,
            feed::feed_items,
            feed::feed_similar,
            feed::feed_mark,
            feed::feed_mark_all_read,
            feed::feed_set_threshold,
            feed::feed_save_collector,
            feed::feed_github_trending,
            feed::feed_unread_count,
            feed::feed_media,
            feed::feed_add_quick_url,
            feed::feed_import_bookmarks,
            feed::feed_sources_list,
            feed::feed_source_add,
            feed::feed_source_toggle,
            feed::feed_source_delete,
            feed::feed_sources_refresh,
            service_status::service_status_check,
            external_claude::external_claude_sessions,
            external_claude::external_claude_send,
            external_claude::external_claude_wait_reply,
            web_access::web_access_status,
            web_push::web_push_send,
            web_access::web_access_set_enabled,
            web_access::web_access_rotate_token,
            web_access::web_access_reply,
            web_access::web_access_emit,
            team_portal::team_portal_status,
            team_portal::team_portal_config_get,
            team_portal::team_portal_config_save,
            team_portal::team_portal_start,
            team_portal::team_portal_stop,
            team_portal::team_portal_tunnel_start,
            team_portal::team_portal_tunnel_stop,
            team_portal::team_portal_members_list,
            team_portal::team_portal_member_create,
            team_portal::team_portal_member_update,
            team_portal::team_portal_member_rotate_code,
            team_portal::team_portal_member_revoke,
            team_portal::team_portal_member_delete,
            team_portal::team_portal_reply,
            team_portal::team_portal_notify,
            team_portal::team_portal_read_upload,
            mail::mail_settings,
            mail::mail_accounts,
            mail::mail_save_settings,
            mail::mail_imap_list,
            mail::mail_imap_test,
            mail::mail_imap_save,
            mail::mail_imap_remove,
            mail::mail_unread_summary,
            mail::mail_list,
            mail::mail_labels,
            mail::mail_thread,
            mail::mail_save_draft,
            mail::mail_compose_draft,
            mail::mail_delete_draft,
            mail::mail_pending_agent_drafts,
            mail::mail_dismiss_agent_draft,
            mail::mail_follow_ups,
            mail::mail_mark_follow_up_done,
            mail::mail_send_draft,
            mail::mail_modify,
            mail::mail_download_attachment,
            mail::mail_link_session,
            mail::mail_session_link,
            mail::mail_thread_sessions,
            mail::mail_sync_access,
            mail::mail_set_session_access,
            mail::mail_remove_session_access,
            irgat_scope::irgat_scope_sync,
            irgat_scope::irgat_scope_set_session,
            irgat_scope::irgat_scope_remove_session,
            cursor_store::cursor_tool_calls,
            cursor_store::cursor_subagent_runs,
            harness::harness_resolve_cursor,
            harness::harness_resolve_codex,
            harness::harness_resolve_opencode,
            harness::harness_resolve_configured,
            harness::harness_runtime_binary_paths,
            harness::harness_resolve_claude,
            harness::claude_mcp_list,
            mcp::mcp_discover,
            mcp::mcp_add,
            mcp::mcp_remove,
            shared_mcp::shared_mcp_list,
            shared_mcp::shared_mcp_save,
            shared_mcp::shared_mcp_remove,
            shared_mcp::shared_mcp_specs,
            shared_mcp::shared_mcp_executor_url,
            shared_mcp::shared_mcp_test,
            computer_use::computer_use_status,
            computer_use::computer_use_update,
            computer_use::computer_use_disable_telemetry,
            computer_use::computer_use_grant_permissions,
            computer_use::computer_use_windows,
            computer_use::computer_use_select,
            computer_use::computer_use_selected,
            computer_use::computer_use_revoke,
            computer_use::computer_use_call,
            lightpanda::lightpanda_status,
            lightpanda::lightpanda_install,
            lightpanda::lightpanda_sidecar_start,
            lightpanda::lightpanda_sidecar_stop,
            lightpanda::lightpanda_sidecar_status,
            harness::claude_mcp_add,
            harness::claude_mcp_remove,
            harness::mcp_provider_login,
            harness::harness_resolve_omp,
            harness::harness_resolve_pi,
            harness::harness_resolve_fx,
            harness::harness_resolve_grok,
            harness::harness_resolve_hermes,
            harness::harness_resolve_devin,
            harness::harness_resolve_vibe,
            harness::harness_resolve_antigravity,
            harness::harness_free_port,
            harness::harness_spawn,
            codex_irgat_store::codex_irgat_store_prepare,
            codex_irgat_store::codex_irgat_store_copy,
            codex_irgat_store::codex_irgat_store_restore_agent_state,
            harness::harness_write,
            harness::harness_kill,
            harness::harness_kill_all,
            harness::harness_forget_session,
            harness::harness_kept_list,
            harness::harness_reattach,
            harness::harness_kept_discard,
            harness::harness_http,
            harness::harness_sse_open,
            harness::harness_sse_close,
            harness::harness_exec,
            harness_updates::harness_latest_version,
            harness_updates::harness_update_check_claim,
            harness_updates::harness_update,
            self_update::self_update_info,
            self_update::self_update_check,
            self_update::self_update_install_release,
            self_update::self_update_install_source,
            self_update::self_update_relaunch,
            harness::provider_account_remove,
            account_identity::provider_account_identity,
            pi_usage::fetch_pi_usage,
            rate_limits::fetch_claude_usage,
            rate_limits::fetch_opencode_go_usage,
            devin_usage::fetch_devin_usage,
            cursor_usage::fetch_cursor_usage,
            antigravity_usage::fetch_antigravity_usage,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_status,
            pty::pty_kill,
            pty::pty_kill_all,
            session_store::session_upsert,
            session_store::session_list_by_project,
            session_store::session_rebase_project,
            session_store::session_list_linked,
            session_store::session_list_recent,
            session_store::session_search,
            session_store::cancel_session_search,
            session_store::session_get,
            irgat_transcript::irgat_session_get,
            irgat_transcript::irgat_session_page,
            irgat_transcript::irgat_session_upsert,
            irgat_transcript::irgat_session_find,
            session_store::session_delete,
            session_store::session_set_archived,
            session_store::session_set_pinned,
            session_store::session_set_linked_work_item,
            session_store::session_set_in_flight,
            session_store::session_list_in_flight,
            session_store::session_take_in_flight,
            session_store::workspace_set_snapshot,
            session_store::workspace_get_snapshot,
            notes::notes_list,
            notes::notes_get,
            notes::notes_upsert,
            artifacts::artifacts_list,
            artifacts::artifacts_get,
            artifacts::artifacts_upsert,
            artifacts::artifacts_delete,
            notes::notes_delete,
            notes::notes_save_image,
            notes::notes_save_image_bytes,
            notes::notes_image_path,
            notes::notes_append,
            notes::notes_search,
            ideas::ideas_load,
            ideas::ideas_board_create,
            ideas::ideas_board_rename,
            ideas::ideas_board_delete,
            ideas::ideas_list_create,
            ideas::ideas_list_rename,
            ideas::ideas_list_move,
            ideas::ideas_list_delete,
            ideas::ideas_card_create,
            ideas::ideas_card_update,
            ideas::ideas_card_move,
            ideas::ideas_card_delete,
            ideas::ideas_card_restore,
            ideas::ideas_label_save,
            ideas::ideas_label_delete,
            ideas::ideas_search,
            kanban::kanban_board,
            kanban::kanban_boards_list,
            kanban::kanban_board_create,
            kanban::kanban_board_delete,
            kanban::kanban_rename_project,
            kanban::kanban_card_create,
            kanban::kanban_card_update,
            kanban::kanban_card_set_meta,
            kanban::kanban_card_move,
            kanban::kanban_card_delete,
            kanban::kanban_card_restore,
            kanban::kanban_card_relate,
            kanban::kanban_card_brief,
            kanban::kanban_column_create,
            kanban::kanban_column_rename,
            kanban::kanban_column_move,
            kanban::kanban_column_delete,
            kanban::kanban_column_restore,
            kanban::kanban_card_link_session,
            kanban::kanban_session_status,
            kanban::kanban_session_links,
            kanban::kanban_sync_sessions,
            irgat::irgat_load,
            irgat::irgat_read,
            irgat::irgat_save,
            irgat::irgat_workspace_dir,
            checkpoint::session_checkpoint_ensure,
            checkpoint::session_checkpoint_begin_turn,
            checkpoint::session_checkpoint_finish_turn,
            checkpoint::session_checkpoint_prepare,
            checkpoint::session_checkpoint_capture,
            checkpoint::session_checkpoint_status,
            checkpoint::session_checkpoint_apply,
            checkpoint::session_checkpoint_worker_begin,
            checkpoint::session_checkpoint_worker_review,
            checkpoint::session_checkpoint_cleanup_safe,
            checkpoint::session_checkpoint_forget,
            checkpoint::session_checkpoint_file_diff,
            checkpoint::session_checkpoint_undo,
            checkpoint::session_checkpoint_keep,
            set_traffic_lights_visible,
            set_window_background_blur,
            set_dock_badge,
            set_trackpad_zoom_enabled,
            #[cfg(target_os = "macos")]
            menu::keybindings_set_overrides,
            #[cfg(target_os = "macos")]
            menu::autosave_set_enabled,
            open_new_window,
            window::hide_window,
            window::destroy_window,
            window::quit_poll_reply,
            window::quit_decision,
            window::quit_ready,
            window::set_window_glass_enabled,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_set_enabled,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_prepare,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_fit,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_submit,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_take,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_ack,
            #[cfg(target_os = "macos")]
            quick_composer::screenshots::quick_composer_release_capture,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_capture,
            #[cfg(target_os = "macos")]
            quick_composer::git_popup::quick_git_open,
            #[cfg(target_os = "macos")]
            quick_composer::git_popup::quick_git_state,
            #[cfg(target_os = "macos")]
            quick_composer::git_popup::quick_git_fit,
            #[cfg(target_os = "macos")]
            quick_composer::git_popup::quick_git_complete,
            #[cfg(target_os = "macos")]
            quick_composer::git_popup::quick_composer_dismiss,
            #[cfg(target_os = "macos")]
            island::island_publish,
            #[cfg(target_os = "macos")]
            island::island_set_enabled,
            #[cfg(target_os = "macos")]
            island::island_state,
            #[cfg(target_os = "macos")]
            island::island_fit,
            #[cfg(target_os = "macos")]
            island::island_moved,
            #[cfg(target_os = "macos")]
            island::island_action,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_chat_sync,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_chat_publish,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_chat_state,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_chat_ready,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_chat_action,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_chat_take,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_chat_accept,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_chat_reply,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_chat_keep_alive,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_chat_switch,
            #[cfg(target_os = "macos")]
            irgat_chat::irgat_menu_bar_set_visible,
            irgat_groups::irgat_groups_load,
            irgat_groups::irgat_groups_save,
            irgat_groups::irgat_group_transcript_load,
            irgat_groups::irgat_group_transcript_save,
            irgat_groups::irgat_group_delete,
            window_transfer::stage_window_transfer,
            window_transfer::take_window_transfer,
            chat_background::save_chat_background,
            chat_background::remove_chat_background,
            chat_background::save_project_chat_background,
            chat_background::remove_project_chat_background,
            project_logo::save_project_logo,
            project_logo::remove_project_logo,
            project_logo::forget_logo_file,
            opened_files::take_opened_files,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Irgatos");

    app.run(|handle, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => {
            // A visible floating panel must not make a hidden workspace
            // unreachable from the Dock.
            if !window::workspace_windows(handle)
                .iter()
                .any(|window| window.is_visible().unwrap_or(false))
            {
                let _ = window::show_hidden_or_open_new(handle);
            }
        }
        // Finder "Open With" or a double-click on a Markdown file.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Opened { urls } => {
            let paths = urls.iter().filter_map(|url| url.to_file_path().ok());
            opened_files::open(handle, paths);
        }
        tauri::RunEvent::Ready => {
            #[cfg(target_os = "macos")]
            {
                macos::request_badge_authorization();
                notifications::install_delegate(handle);
                #[cfg(debug_assertions)]
                macos::prefer_bundle_dock_icon();
            }
            window::ensure_launch_window_visible(handle);
        }
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Destroyed,
            ..
        } => {
            window::forget_quit_window(handle, &label);
            browser::window_closed(&label);
            browser_agent::window_closed(&label);
            let other_window = window::workspace_windows(handle)
                .iter()
                .any(|window| window.label() != label);
            control::window_closed(handle, &label);
            remote::window_closed(handle, &label);
            local_engine::window_closed(handle, &label);
            #[cfg(target_os = "macos")]
            irgat_chat::window_closed(handle, &label);
            #[cfg(target_os = "macos")]
            island::window_closed(handle, &label);
            if !other_window {
                reap_harness_children(handle);
            }
        }
        tauri::RunEvent::ExitRequested { api, code, .. } => {
            if window::allow_exit() {
                return;
            }
            api.prevent_exit();
            // Last window destroyed (red button). Stay in the dock on macOS;
            // ⌘Q is a separate menu handler and arrives with an exit code.
            // Linux and Windows have no dock, so the last close is a quit.
            if !should_request_quit(code) {
                return;
            }
            window::request_quit(handle);
        }
        tauri::RunEvent::Exit => {
            handle.state::<remote::RemoteConnections>().shutdown();
            team_portal::shutdown(handle);
            // Interrupts the engine's turns cleanly and closes its database.
            handle.state::<local_engine::LocalEngine>().shutdown();
            worktree_lifecycle::stop_all_setups();
            reap_harness_children(handle);
            handoff_transcript::clear();
        }
        _ => {}
    });
}

fn reap_harness_children(handle: &tauri::AppHandle) {
    if let Some(host) = handle.try_state::<harness::HarnessHost>() {
        // A confirmed quit leaves kept Claude chats mid-turn running for the
        // next app (see `kept`); closing the last window ends everything.
        if window::allow_exit() {
            host.kill_all_but(&control::active_sessions(handle), Some(handle));
        } else {
            host.kill_all();
        }
    }
    if let Some(host) = handle.try_state::<pty::PtyHost>() {
        host.kill_all();
    }
    if let Some(host) = handle.try_state::<lightpanda::LightpandaHost>() {
        host.stop();
    }
    agent_chrome::shutdown();
}

#[cfg(all(debug_assertions, target_os = "macos"))]
pub fn ensure_macos_dev_bundle() {
    macos::ensure_dev_bundle();
}

#[cfg(test)]
mod tests {
    use super::should_request_quit;

    #[test]
    fn explicit_exit_requests_quit() {
        assert!(should_request_quit(Some(0)));
    }

    #[cfg(any(target_os = "linux", target_os = "windows"))]
    #[test]
    fn last_window_close_requests_quit_without_dock() {
        assert!(should_request_quit(None));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn last_window_close_stays_alive_with_dock() {
        assert!(!should_request_quit(None));
    }
}
