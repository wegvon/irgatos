//! Agents Irgatos starts cannot send mail with the user's own CLIs.
//!
//! An Antigravity Irgat once ran `gog gmail send` forty-five times on its own,
//! and quitting did not stop it. Irgatos's own mail path already never sends
//! from an agent (`mail.draft` saves a draft; the Send button on the Mail page
//! sends it). This closes the CLI underneath: gog reads the default of its
//! global `--gmail-no-send` flag from `GOG_GMAIL_NO_SEND`, so setting it in
//! the agent's process makes every gog it runs, in any shell or script it
//! starts, refuse Gmail sends. An environment variable survives login shells
//! that rebuild PATH, which a wrapper on PATH would not.
//!
//! Drafts still work (`gog gmail drafts create`), and the user sends them from
//! the Mail page or Gmail. Irgatos's own Mail page runs gog from the app
//! process, which does not carry this variable.

use std::process::Command;

/// Variables set in every agent process, and their values.
pub const AGENT_ENV: [(&str, &str); 1] = [("GOG_GMAIL_NO_SEND", "1")];

pub fn configure_child(cmd: &mut Command) {
    for (key, value) in AGENT_ENV {
        cmd.env(key, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agents_get_gog_no_send() {
        let mut cmd = Command::new("true");
        configure_child(&mut cmd);
        let value = cmd
            .get_envs()
            .find(|(key, _)| *key == "GOG_GMAIL_NO_SEND")
            .and_then(|(_, value)| value)
            .map(|value| value.to_string_lossy().into_owned());
        assert_eq!(value.as_deref(), Some("1"));
    }
}
