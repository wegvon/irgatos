# Provider setup

Install and sign in to at least one supported agent before using Irgatos. Irgatos runs the CLIs you install and reuses their existing logins.

Follow each provider’s linked installation guide for platform requirements and installation options. Use the installation and login commands below where provided.

- [Claude Code](https://claude.com/product/claude-code) - `claude auth login`
- [Codex](https://developers.openai.com/codex/cli) - `codex login`
- [Cursor CLI](https://cursor.com/cli) - `agent login`
- [Grok Build](https://docs.x.ai/build/overview) - `curl -fsSL https://x.ai/cli/install.sh | bash` then `grok login`
- [OpenCode](https://opencode.ai) - `opencode auth login`
- [Antigravity](https://antigravity.google/docs/cli-install) (macOS/Linux) - `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then run `agy` once to sign in. Irgatos talks to Antigravity through its separate ACP server (`agy_acp_server.par`), which the CLI installer does not include. Download the archive for your platform from the [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) (entry `antigravity-acp`) and unzip it into `~/.local/share/agy-acp`, keeping `localharness_external` next to `agy_acp_server.par`. For example, on an Apple Silicon Mac with version 1.4.5:

  ```bash
  mkdir -p ~/.local/share/agy-acp && cd ~/.local/share/agy-acp
  curl -fLO https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.5-darwin-arm64.zip
  unzip -o agy-acp-server-1.4.5-darwin-arm64.zip && rm agy-acp-server-1.4.5-darwin-arm64.zip
  ```

  Use `darwin-x86_64` on an Intel Mac, or the `linux-x86_64` / `linux-arm64` archive under `releases/linux/` on Linux, and check the registry for the current version. Restart Irgatos afterwards.
- [Pi](https://pi.dev/) - `npm install -g @earendil-works/pi-coding-agent`
- [omp](https://omp.sh) - `curl -fsSL https://omp.sh/install | sh`
- [fx](https://fx.sh) - `curl -fsSL https://fx.sh/setup.sh | bash` then `fx login`
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) - macOS/Linux: `curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash`; Windows PowerShell: `iex (irm https://hermes-agent.nousresearch.com/install.ps1)`; then run `hermes model`
- [Devin CLI](https://docs.devin.ai/cli) - macOS/Linux: `curl -fsSL https://cli.devin.ai/install.sh | bash` (or `brew install --cask devin-cli`); Windows PowerShell: `irm https://static.devin.ai/cli/setup.ps1 | iex`; then run `devin auth login` (Irgatos reuses that login)

- [Mistral Vibe](https://github.com/mistralai/mistral-vibe) - macOS/Linux: `curl -LsSf https://mistral.ai/vibe/install.sh | bash` (or `uv tool install mistral-vibe`); then run `vibe` once to sign in with your Mistral account, or `vibe --setup` to save a Mistral API key. Irgatos runs its ACP server, `vibe-acp`, which the installer adds next to `vibe`. Your Irgatos access level picks Vibe's mode: supervised runs as Ask, auto-accept edits as Accept Edits, full access as Auto Approve.

One provider is enough. Irgatos probes for each CLI at startup and disables the ones it can’t find, with a hint about how to install them, so a missing Codex doesn’t stop you from working on anything else.

Once a provider is installed and signed in, open a project folder in Irgatos, choose that agent, and send a message. For sessions on another machine, install and authenticate the providers on the host as described in [remote access](remote-access.md).

To run Irgatos from a checkout, see [building from source](building.md). Return to the [README](../README.md) for desktop downloads.
