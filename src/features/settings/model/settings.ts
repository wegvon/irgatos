import {
  ALT,
  IS_MAC,
  IS_WIN,
  MOD,
  SHIFT,
} from "../../../platform/tauri/platform";
import {
  canonicalShortcut,
  isGlobalShortcut,
  QUICK_COMPOSER_DEFAULT_SHORTCUT,
  quickComposerShortcutLabel,
  shortcutFromKeyEvent,
  shortcutTokens,
} from "../../quick-composer/model/quickComposerShortcut";
import { readFlag, writeFlag } from "./storageFlags";

const SECTION_KEY = "irgat.settingsSection";

export type SettingsSectionId =
  | "general"
  | "connections"
  | "appearance"
  | "keybindings"
  | "diagnostics"
  | "chat"
  | "voice"
  | "adhd"
  | "providers"
  | "usage"
  | "mcp"
  | "secrets"
  | "skills"
  | "irgats"
  | "code-pipeline"
  | "semantic-search"
  | "inbox"
  | "worktrees"
  | "archive";

/** Rail buckets. Sections list in order under their group label. */
export type SettingsGroupId = "app" | "agents" | "workspace";

export const SETTINGS_GROUPS: { id: SettingsGroupId; label: string }[] = [
  { id: "app", label: "App" },
  { id: "agents", label: "Agents" },
  { id: "workspace", label: "Workspace" },
];

export type SettingsSection = {
  id: SettingsSectionId;
  group: SettingsGroupId;
  label: string;
  description: string;
  /** Extra words search matches the section on, beyond its label. */
  keywords?: string;
};

export const SETTINGS_SECTIONS: SettingsSection[] = [
  {
    id: "general",
    group: "app",
    label: "General",
    description:
      "The build you are running, how Irgatos reaches you, and the panels it shows.",
    keywords: "version update sounds notifications notes rail",
  },
  {
    id: "connections",
    group: "app",
    label: "Connections",
    description: "Connect your machines and run agents remotely through SSH.",
    keywords: "ssh remote host machine server environment always on",
  },
  {
    id: "appearance",
    group: "app",
    label: "Appearance",
    description:
      "Theme, palette, tint, translucency, workspace layout, and conversation backgrounds.",
    keywords:
      "theme dark light color palette accent glass blur zoom scale wallpaper rail sidebar",
  },
  {
    id: "keybindings",
    group: "app",
    label: "Keybindings",
    description:
      "Every shortcut the workspace handles, from the app menu and the key handler.",
    keywords: "shortcut hotkey keyboard binding",
  },
  {
    id: "diagnostics",
    group: "app",
    label: "Diagnostics",
    description:
      "What Irgatos is running and storing right now, and a report to share when something goes wrong. It never includes a token, password or key.",
    keywords:
      "health status debug report processes terminal pty engine database sqlite wal snapshot ssh tunnel phone relay browser access",
  },
  {
    id: "chat",
    group: "agents",
    label: "Chat",
    description:
      "A standing prompt every chat hears, how transcripts read, what the composer does with a follow-up, how files save, and how diffs open.",
    keywords:
      "transcript composer prompt message diff review layout format save editor standing system instructions",
  },
  {
    id: "voice",
    group: "agents",
    label: "Voice",
    description:
      "Dictate into the composer, talk to agents hands-free, and how Irgatos turns speech into text.",
    keywords:
      "voice dictation dictate speech microphone mic transcription whisper speak talk",
  },
  {
    id: "adhd",
    group: "agents",
    label: "ADHD mode",
    description:
      "Agents answer in a shape an ADHD brain can act on: the next action first, numbered steps, where things stand, and no filler.",
    keywords:
      "adhd focus attention i-have-adhd ponytail lazy senior yagni lite full ultra next step brief concise output style dikkat odak",
  },
  {
    id: "providers",
    group: "agents",
    label: "Providers",
    description:
      "Provider accounts, agent CLIs Irgatos can drive, and the model new sessions start with.",
    keywords:
      "account sign in login model harness claude codex gemini cli default hooks",
  },
  {
    id: "usage",
    group: "agents",
    label: "Usage",
    description:
      "Plan limits and what is left for each agent CLI, read from the CLIs you are signed in to.",
    keywords:
      "quota limit usage plan tier rate reset billing claude codex cursor opencode devin",
  },
  {
    id: "mcp",
    group: "agents",
    label: "MCP",
    description:
      "Find MCP servers across providers and manage their connections.",
    keywords:
      "tools servers connections oauth authenticate login claude codex cursor opencode",
  },
  {
    id: "secrets",
    group: "agents",
    label: "Vault",
    description:
      "API keys and logins agents use without seeing them: where each may be sent, whether to ask first, and where it was used.",
    keywords:
      "secret secrets password login username api key token credential vault keychain redact revoke gizli şifre anahtar kasa parola",
  },
  {
    id: "skills",
    group: "agents",
    label: "Skills",
    description:
      "Discover and manage file skills from project, personal, and harness folders.",
    keywords: "skill instructions prompt",
  },
  {
    id: "irgats",
    group: "agents",
    label: "Irgats",
    description:
      "The resident agent beside your tabs, and which projects have one.",
    keywords: "irgat resident agent mascot claim project title bar",
  },
  {
    id: "code-pipeline",
    group: "agents",
    label: "Code Pipeline",
    description:
      "Write, verify, cross-model review, auto-patch, open PRs, and merge with one click — plus zero-CI GitHub /irgat triggers.",
    keywords:
      "code pipeline review patch pr pull request merge github action irgat builder reviewer auto",
  },
  {
    id: "semantic-search",
    group: "agents",
    label: "Semantic Search",
    description:
      "Embedding service, periodic automatic background updates, and per-project semantic code indexes.",
    keywords:
      "semantic search embed embedding embeddinggemma vector index code.search periodic auto update schedule remote",
  },
  {
    id: "inbox",
    group: "workspace",
    label: "Inbox",
    description:
      "Manage Inbox services and notification preferences for each project.",
    keywords:
      "github gitlab linear jira atlassian azure devops connect token integration",
  },
  {
    id: "archive",
    group: "workspace",
    label: "Archive",
    description: "Projects and conversations you have archived.",
    keywords: "archived restore delete hidden",
  },
  {
    id: "worktrees",
    group: "workspace",
    label: "Worktrees",
    description: "Manage additional worktrees for each project.",
    keywords: "git branch worktree working copy project create delete",
  },
];

export function settingsSectionsByGroup(): {
  id: SettingsGroupId;
  label: string;
  sections: SettingsSection[];
}[] {
  return SETTINGS_GROUPS.map((group) => ({
    ...group,
    sections: SETTINGS_SECTIONS.filter((section) => section.group === group.id),
  })).filter((group) => group.sections.length > 0);
}

/**
 * One searchable control. `id` is the row's `data-setting-id` in SettingsView,
 * which is also what Settings scrolls to when it opens on an anchor.
 */
export type SettingsEntry = {
  id: string;
  section: SettingsSectionId;
  label: string;
  keywords?: string;
};

export const SETTINGS_INDEX: SettingsEntry[] = [
  {
    id: "remote-machines",
    section: "connections",
    label: "Your machines",
    keywords: "ssh remote connect host server environment",
  },
  {
    id: "memory-bear",
    section: "connections",
    label: "MemoryBear",
    keywords: "memory long-term recall remember bellek hafıza irgat vps tailscale",
  },
  {
    id: "browser-access",
    section: "connections",
    label: "Browser access",
    keywords: "web browser ipad phone tailscale remote access token",
  },
  {
    id: "team-access",
    section: "connections",
    label: "Team Access (Ekip Erişimi)",
    keywords: "team staff personel ekip portal cloudflare tunnel access code employee",
  },
  {
    id: "secrets",
    section: "secrets",
    label: "Vault",
    keywords: "secret secrets password login api key token credential vault keychain revoke audit kasa",
  },
  {
    id: "mcp-servers",
    section: "mcp",
    label: "MCP servers",
    keywords: "claude tools connections oauth authenticate login add remove",
  },
  {
    id: "shared-mcp",
    section: "mcp",
    label: "Shared with every agent",
    keywords:
      "shared mcp servers every agent executor sign in once vault key bearer cursor codex claude opencode ortak",
  },
  {
    id: "lightpanda",
    section: "mcp",
    label: "Lightpanda Headless Browser",
    keywords:
      "lightpanda headless browser cdp playwright puppeteer scraping research install mcp",
  },
  {
    id: "semantic-search-service",
    section: "semantic-search",
    label: "Semantic search",
    keywords:
      "semantic code search embedding embeddinggemma endpoint url api key vector agents turn on off",
  },
  {
    id: "semantic-search-schedule",
    section: "semantic-search",
    label: "Periyodik otomatik güncelleme",
    keywords:
      "semantic periodic auto update refresh schedule interval remote minutes background",
  },
  {
    id: "code-graph",
    section: "semantic-search",
    label: "Code graph (Graphify)",
    keywords:
      "code graph graphify mcp structure symbols calls imports ast install uv auto refresh",
  },
  {
    id: "code-graph-projects",
    section: "semantic-search",
    label: "Code graphs",
    keywords: "code graph graphify build update remove open graph html project",
  },
  {
    id: "semantic-search-projects",
    section: "semantic-search",
    label: "Semantic search indexes",
    keywords:
      "semantic index rebuild progress status project code embedding update all",
  },
  {
    id: "irgats-enabled",
    section: "irgats",
    label: "Show irgats",
    keywords: "irgat agent rail hide",
  },
  {
    id: "rail-irgats-pinned",
    section: "irgats",
    label: "Pin irgats to the icon rail",
    keywords: "irgat rail compact collapsed icons top divider project picker",
  },
  ...(IS_MAC
    ? [
        {
          id: "irgat-menu-bar-icon",
          section: "irgats" as const,
          label: "Menu bar icon",
          keywords: "irgat menu bar tray status icon quick composer macos hide",
        },
        {
          id: "island",
          section: "irgats" as const,
          label: "Island",
          keywords:
            "island floating bar panel above every app needs you working finished approvals answer always on top",
        },
      ]
    : []),
  {
    id: "irgat-team-rules",
    section: "irgats",
    label: "Shared Irgat rules & defaults",
    keywords:
      "shared rules team rules ortak kurallar preapproved commands defaults new irgat irgat-share permissions",
  },
  {
    id: "irgat-list",
    section: "irgats",
    label: "Your irgats",
    keywords:
      "irgat reset soul name projects sessions sidebar visibility hidden show",
  },
  {
    id: "code-pipeline-models",
    section: "code-pipeline",
    label: "Code Pipeline models",
    keywords:
      "builder reviewer patcher cross model harness claude antigravity vibe",
  },
  {
    id: "code-pipeline-delivery",
    section: "code-pipeline",
    label: "Auto PR & 1-click merge",
    keywords:
      "pull request pr commit push squash merge rebase rounds verification",
  },
  {
    id: "code-pipeline-project-defaults",
    section: "code-pipeline",
    label: "Per-project Auto Review defaults",
    keywords:
      "auto review chat project default on off pill remote normal sohbet",
  },
  {
    id: "code-pipeline-github",
    section: "code-pipeline",
    label: "GitHub /irgat comment trigger",
    keywords:
      "github action comment trigger irgat poll allowed authors zero ci",
  },
  {
    id: "code-pipeline-quick-launch",
    section: "code-pipeline",
    label: "Quick launch pipeline",
    keywords: "start run pipeline task quick launch",
  },
  {
    id: "irgat-agent-browser",
    section: "irgats",
    label: "Agents' browser",
    keywords:
      "browser chrome irgatos chrome google sign in login passkey panel agents web",
  },
  {
    id: "irgat-mac-tools",
    section: "irgats",
    label: "Mac tools",
    keywords:
      "coolify dokploy cloudflare wrangler cloudflared tailscale stripe treg github gh 1password op gitleaks commit secret cli tools servers",
  },
  {
    id: "irgat-lightpanda",
    section: "irgats",
    label: "Headless browser for Irgats",
    keywords:
      "lightpanda headless browser cdp habits background research scraping playwright",
  },
  {
    id: "local-engine",
    section: "connections",
    label: "Local engine",
    keywords:
      "local engine host background loopback claude antigravity vibe keep running window closed",
  },
  {
    id: "new-chat-worktree",
    section: "worktrees",
    label: "Start new chats in a worktree",
    keywords: "default isolate parallel checkout new session branch",
  },
  {
    id: "project-worktrees",
    section: "worktrees",
    label: "Project worktrees",
    keywords: "git branch working copy create delete manage",
  },
  {
    id: "completion-gate",
    section: "worktrees",
    label: "Completion Gate",
    keywords:
      "validator verify check typecheck tsc tests npm cargo lint stop hook retry agent turn verified",
  },
  {
    id: "update",
    section: "general",
    label: "Version",
    keywords: "update upgrade release what's new build changelog",
  },
  {
    id: "update-source",
    section: "general",
    label: "Update source",
    keywords: "update repository github releases source checkout git rebuild",
  },
  {
    id: "sounds",
    section: "general",
    label: "Sounds",
    keywords: "audio cue chime mute volume",
  },
  {
    id: "notifications",
    section: "general",
    label: "Notifications",
    keywords: "notify alert toast permission reminder background",
  },
  {
    id: "notification-mode",
    section: "general",
    label: "Notification mode and Focus",
    keywords: "focus dnd do not disturb mute needs you irgats only catch-up",
  },
  {
    id: "notes",
    section: "general",
    label: "Notes",
    keywords: "notebook markdown rail scratchpad",
  },
  ...(IS_MAC
    ? [
        {
          id: "quick-composer",
          section: "general" as const,
          label: "Quick composer",
          keywords: "spotlight global shortcut hotkey floating prompt anywhere",
        },
      ]
    : []),
  {
    id: "working-agents",
    section: "general",
    label: "Working agents",
    keywords: "live running sessions rail card",
  },
  {
    id: "file-tabs",
    section: "general",
    label: "File tabs",
    keywords: "editor open top workspace normal session pane beside chat",
  },
  {
    id: "tab-animations",
    section: "general",
    label: "Tab animations",
    keywords: "motion open close resize transition",
  },
  {
    id: "tab-auto-close",
    section: "general",
    label: "Auto-close idle tabs",
    keywords: "tabs idle close memory clean up tidy limit",
  },
  ...(IS_WIN
    ? [
        {
          id: "close-to-tray",
          section: "general" as const,
          label: "Close to tray",
          keywords: "minimize background quit exit window taskbar windows",
        },
      ]
    : []),
  {
    id: "theme",
    section: "appearance",
    label: "Theme",
    keywords: "dark light system appearance mode",
  },
  {
    id: "interface-style",
    section: "appearance",
    label: "Interface",
    keywords:
      "classic v2 studio abotix new look design redesign layout cards floating panels flat hairline minimal style",
  },
  {
    id: "palette",
    section: "appearance",
    label: "Palette",
    keywords:
      "color colour scheme preset paper sage sea lavender rose claude ember green blue purple pink orange coral warm",
  },
  {
    id: "accent-color",
    section: "appearance",
    label: "Accent color",
    keywords: "highlight bubble send button tint",
  },
  {
    id: "diff-colors",
    section: "appearance",
    label: "Diff colors",
    keywords:
      "colorblind color blind accessibility added removed red green blue orange high contrast changes",
  },
  {
    id: "hue",
    section: "appearance",
    label: "Hue",
    keywords: "tint color chrome",
  },
  {
    id: "saturation",
    section: "appearance",
    label: "Saturation",
    keywords: "tint color neutral grey gray",
  },
  {
    id: "dark-lightness",
    section: "appearance",
    label: "Dark-mode lightness",
    keywords: "black brightness contrast background",
  },
  {
    id: "sidebar-opacity",
    section: "appearance",
    label: "Sidebar opacity",
    keywords: "glass translucent transparency vibrancy",
  },
  {
    id: "blur",
    section: "appearance",
    label: "Blur radius",
    keywords: "glass translucent vibrancy backdrop",
  },
  {
    id: "main-pane-glass",
    section: "appearance",
    label: "Main pane glass",
    keywords: "translucent transparency body window",
  },
  {
    id: "interface-scale",
    section: "appearance",
    label: "Interface scale",
    keywords: "zoom font size bigger smaller ui",
  },
  {
    id: "developer-mode",
    section: "appearance",
    label: "Developer mode",
    keywords: "developer code changes diff git github inbox pull request pr advanced gelistirici",
  },
  {
    id: "collapsed-project-rail",
    section: "appearance",
    label: "Collapsed project rail",
    keywords: "sidebar compact icons hidden navigation layout",
  },
  {
    id: "show-excluded-files",
    section: "appearance",
    label: "Show excluded files",
    keywords: "explorer gitignore ignored hidden files tree",
  },
  {
    id: "chat-background",
    section: "appearance",
    label: "Chat background",
    keywords: "wallpaper image picture opacity backdrop",
  },
  {
    id: "standing-prompt",
    section: "chat",
    label: "Standing prompt",
    keywords:
      "system prompt instructions every chat session inject always custom sabit talimat",
  },
  {
    id: "transcript-layout",
    section: "chat",
    label: "Transcript layout",
    keywords: "full width chat bubble message",
  },
  {
    id: "anchor-prompts",
    section: "chat",
    label: "Anchor prompts to top",
    keywords: "scroll position sticky message",
  },
  {
    id: "follow-up",
    section: "chat",
    label: "Follow-up behavior",
    keywords: "queue steer interrupt send while running",
  },
  {
    id: "model-controls",
    section: "chat",
    label: "Model controls",
    keywords:
      "effort thinking reasoning fast service tier model picker composer",
  },
  {
    id: "next-prompt",
    section: "chat",
    label: "Suggest next message",
    keywords:
      "prediction predict follow-up ghost autocomplete tab gemini öneri tahmin sonraki mesaj",
  },
  {
    id: "composer-autocorrect",
    section: "chat",
    label: "Autocorrect",
    keywords: "spelling spell check autocorrect typo macos composer",
  },
  {
    id: "composer-mascot",
    section: "chat",
    label: "Composer mascot",
    keywords: "runner animation coin fun",
  },
  {
    id: "format-on-save",
    section: "chat",
    label: "Format on save",
    keywords: "prettier quotes editor save format",
  },
  {
    id: "diff-view",
    section: "chat",
    label: "Diff view",
    keywords: "unified editor review changes working tree",
  },
  {
    id: "empty-session-games",
    section: "chat",
    label: "Empty session games",
    keywords: "pacman snake arcade grid fun",
  },
  {
    id: "voice-dictation",
    section: "voice",
    label: "Dictation",
    keywords: "microphone mic button speech to text composer shortcut",
  },
  {
    id: "voice-access",
    section: "voice",
    label: "Microphone access",
    keywords: "permission privacy allow denied system settings",
  },
  {
    id: "voice-engine",
    section: "voice",
    label: "Transcription engine",
    keywords: "qwen rem turkish cloud openai whisper server",
  },
  {
    id: "voice-language",
    section: "voice",
    label: "Language",
    keywords: "locale turkish english dictation language",
  },
  {
    id: "voice-service",
    section: "voice",
    label: "Transcription service",
    keywords: "endpoint url model api key openai whisper.cpp groq",
  },
  {
    id: "voice-mode-pause",
    section: "voice",
    label: "Pause before sending",
    keywords: "voice mode hands free conversation silence end of speech",
  },
  {
    id: "voice-mode-read-replies",
    section: "voice",
    label: "Read replies aloud",
    keywords: "voice mode text to speech tts say speak answer",
  },
  {
    id: "voice-mode-speech-summary",
    section: "voice",
    label: "Read a short summary",
    keywords: "voice mode summary summarize short brief gemini tts speak",
  },
  {
    id: "voice-mode-voice",
    section: "voice",
    label: "Speech model",
    keywords:
      "drama ema lightning kahya zonos clone npy npz seed turkish speech voice tts provider",
  },
  {
    id: "voice-live-key",
    section: "voice",
    label: "Gemini API key",
    keywords:
      "live voice gemini google api key GEMINI_API_KEY GOOGLE_API_KEY realtime call",
  },
  {
    id: "voice-live-voice",
    section: "voice",
    label: "Live voice",
    keywords: "gemini live speaker puck charon kore fenrir aoede realtime",
  },
  {
    id: "voice-live-model",
    section: "voice",
    label: "Live model",
    keywords: "gemini live native audio flash model realtime",
  },
  {
    id: "voice-live-barge-in",
    section: "voice",
    label: "Interrupt when I talk",
    keywords: "barge in interrupt live voice talk over stop speaking",
  },
  {
    id: "voice-live-transcript",
    section: "voice",
    label: "Save live calls to the chat",
    keywords: "live voice transcript conversation history chat",
  },
  {
    id: "adhd-mode",
    section: "adhd",
    label: "ADHD mode",
    keywords:
      "adhd i-have-adhd always on focus next action numbered steps no preamble",
  },
  {
    id: "adhd-status-bar",
    section: "adhd",
    label: "Show in status bar",
    keywords: "adhd chip footer indicator toggle",
  },
  {
    id: "adhd-chats",
    section: "adhd",
    label: "Per-chat control",
    keywords: "adhd stop adhd mode normal mode command slash i-have-adhd",
  },
  {
    id: "adhd-rules",
    section: "adhd",
    label: "The rules",
    keywords: "adhd ruleset skill license mit ayghri credits",
  },
  {
    id: "ponytail-mode",
    section: "adhd",
    label: "Ponytail mode",
    keywords:
      "ponytail lazy senior dev mode smallest change yagni skipped risk",
  },
  {
    id: "ponytail-level",
    section: "adhd",
    label: "Ponytail level",
    keywords: "ponytail level lite full ultra",
  },
  {
    id: "ponytail-status-bar",
    section: "adhd",
    label: "Show Ponytail in status bar",
    keywords: "ponytail chip footer status bar indicator toggle",
  },
  {
    id: "ponytail-chats",
    section: "adhd",
    label: "Per-chat Ponytail control",
    keywords: "ponytail stop ponytail command slash",
  },
  {
    id: "ponytail-rules",
    section: "adhd",
    label: "Ponytail rules",
    keywords: "ponytail ruleset skill license mit dietrichgebert credits",
  },
  {
    id: "agent-clis",
    section: "providers",
    label: "Agent CLIs",
    keywords:
      "codex opencode cursor grok pi omp fx hermes antigravity devin vibe mistral binary path",
  },
  {
    id: "provider-accounts",
    section: "providers",
    label: "Provider accounts",
    keywords:
      "account sign in login rename remove delete credentials profile usage limit quota exhausted",
  },
  {
    id: "agent-usage",
    section: "usage",
    label: "Agent plan limits",
    keywords:
      "quota limit usage plan tier rate reset billing cycle claude codex cursor opencode devin",
  },
  {
    id: "usage-limit-fallback",
    section: "usage",
    label: "Hold after a usage limit",
    keywords:
      "quota hold pause resume reset fallback wait queue habit automation rate limit",
  },
  {
    id: "show-remaining-usage",
    section: "providers",
    label: "Show remaining usage",
    keywords: "usage limit meter bar left used quota percent",
  },
  {
    id: "mask-emails",
    section: "providers",
    label: "Mask account emails",
    keywords: "email privacy blur hide screenshot account",
  },
  {
    id: "claude-hooks",
    section: "providers",
    label: "Claude Code hooks",
    keywords: "pretooluse settings.json block command notification",
  },
  {
    id: "idle-agents",
    section: "providers",
    label: "Keep idle agents ready",
    keywords: "memory ram cpu performance process warm park background",
  },
  {
    id: "project-notifications",
    section: "inbox",
    label: "Project notifications",
    keywords: "mute resume sounds banners reminders categories",
  },
  {
    id: "github",
    section: "inbox",
    label: "GitHub",
    keywords: "gh cli connect pull request sign in",
  },
  {
    id: "gitlab",
    section: "inbox",
    label: "GitLab",
    keywords: "token self-managed merge request connect",
  },
  {
    id: "azuredevops",
    section: "inbox",
    label: "ADO",
    keywords: "azure devops boards repos pull request pat organization connect",
  },
  {
    id: "jira",
    section: "inbox",
    label: "Jira",
    keywords: "atlassian cloud site email api token issues projects connect",
  },
  {
    id: "linear",
    section: "inbox",
    label: "Linear",
    keywords: "api key issues teams connect",
  },
  {
    id: "show-archived",
    section: "archive",
    label: "Show archived in the sidebar",
    keywords: "hidden conversations list",
  },
];

export type SettingsSearchResult = {
  section: SettingsSectionId;
  sectionLabel: string;
  /** Row to scroll to, or `null` when the whole section matched. */
  settingId: string | null;
  label: string;
};

/** Ranks a label/keyword pair against a lowercased needle; `null` means no match. */
function matchScore(
  needle: string,
  label: string,
  keywords?: string,
): number | null {
  const lower = label.toLowerCase();
  if (lower.startsWith(needle)) return 0;
  if (lower.includes(needle)) return 1;
  if (keywords?.toLowerCase().includes(needle)) return 2;
  return null;
}

/** Individual settings first, then whole sections, so a row wins its own name. */
export function searchSettings(
  query: string,
  limit = 8,
): SettingsSearchResult[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const scored: { score: number; result: SettingsSearchResult }[] = [];

  for (const entry of SETTINGS_INDEX) {
    const score = matchScore(needle, entry.label, entry.keywords);
    if (score == null) continue;
    scored.push({
      score,
      result: {
        section: entry.section,
        sectionLabel: settingsSectionLabel(entry.section),
        settingId: entry.id,
        label: entry.label,
      },
    });
  }

  for (const section of SETTINGS_SECTIONS) {
    const score = matchScore(
      needle,
      section.label,
      `${section.description} ${section.keywords ?? ""}`,
    );
    if (score == null) continue;
    scored.push({
      score: score + 0.5,
      result: {
        section: section.id,
        sectionLabel: section.label,
        settingId: null,
        label: section.label,
      },
    });
  }

  return scored
    .sort(
      (a, b) =>
        a.score - b.score || a.result.label.localeCompare(b.result.label),
    )
    .slice(0, limit)
    .map((item) => item.result);
}

export const SETTINGS_SECTION_DEFAULT: SettingsSectionId = "general";

export function isSettingsSectionId(
  value: unknown,
): value is SettingsSectionId {
  return SETTINGS_SECTIONS.some((section) => section.id === value);
}

export function settingsSectionLabel(id: SettingsSectionId): string {
  return (
    SETTINGS_SECTIONS.find((section) => section.id === id)?.label ?? "General"
  );
}

export function settingsSectionDescription(id: SettingsSectionId): string {
  return (
    SETTINGS_SECTIONS.find((section) => section.id === id)?.description ?? ""
  );
}

export function loadSettingsSection(): SettingsSectionId {
  try {
    const raw = localStorage.getItem(SECTION_KEY);
    return isSettingsSectionId(raw) ? raw : SETTINGS_SECTION_DEFAULT;
  } catch {
    return SETTINGS_SECTION_DEFAULT;
  }
}

export function saveSettingsSection(id: SettingsSectionId) {
  try {
    localStorage.setItem(SECTION_KEY, id);
  } catch {
    // private mode / quota
  }
}

const COMPOSER_RUNNER_KEY = "irgat.composerRunner";

const FOLLOW_UP_BEHAVIOR_KEY = "irgat.followUpBehavior";

const COMPOSER_EFFORT_VISIBLE_KEY = "irgat.composerEffortVisible";

const MODEL_CONTROLS_KEY = "irgat.modelControls";

const FILE_TAB_MODE_KEY = "irgat.fileTabMode";

const TAB_ANIMATIONS_ENABLED_KEY = "irgat.tabAnimationsEnabled";

const COLLAPSED_PROJECT_RAIL_MODE_KEY = "irgat.collapsedProjectRailMode";

export type FollowUpBehavior = "steer" | "queue";

export const FOLLOW_UP_BEHAVIOR_DEFAULT: FollowUpBehavior = "steer";

export function loadFollowUpBehavior(): FollowUpBehavior {
  try {
    const raw = localStorage.getItem(FOLLOW_UP_BEHAVIOR_KEY);
    return raw === "queue" || raw === "steer"
      ? raw
      : FOLLOW_UP_BEHAVIOR_DEFAULT;
  } catch {
    return FOLLOW_UP_BEHAVIOR_DEFAULT;
  }
}

export function saveFollowUpBehavior(value: FollowUpBehavior) {
  try {
    localStorage.setItem(FOLLOW_UP_BEHAVIOR_KEY, value);
  } catch {
    // private mode / quota
  }
}

export type FileTabMode = "pane" | "workspace";

export const FILE_TAB_MODE_DEFAULT: FileTabMode = "pane";

/** Choose whether an ordinary file joins the active pane or gets a top tab. */
export function loadFileTabMode(): FileTabMode {
  try {
    const raw = localStorage.getItem(FILE_TAB_MODE_KEY);
    return raw === "pane" || raw === "workspace" ? raw : FILE_TAB_MODE_DEFAULT;
  } catch {
    return FILE_TAB_MODE_DEFAULT;
  }
}

export function saveFileTabMode(value: FileTabMode) {
  try {
    localStorage.setItem(FILE_TAB_MODE_KEY, value);
  } catch {
    // private mode / quota
  }
}

export const TAB_ANIMATIONS_ENABLED_DEFAULT = false;

export function loadTabAnimationsEnabled(): boolean {
  return readFlag(TAB_ANIMATIONS_ENABLED_KEY) ?? TAB_ANIMATIONS_ENABLED_DEFAULT;
}

export function saveTabAnimationsEnabled(value: boolean) {
  writeFlag(TAB_ANIMATIONS_ENABLED_KEY, value);
}

export type CollapsedProjectRailMode = "compact" | "hidden";

export const COLLAPSED_PROJECT_RAIL_MODE_DEFAULT: CollapsedProjectRailMode =
  "compact";

export const COLLAPSED_PROJECT_RAIL_MODE_CHANGE_EVENT =
  "irgat:collapsed-project-rail-mode-change";

export function loadCollapsedProjectRailMode(): CollapsedProjectRailMode {
  try {
    const raw = localStorage.getItem(COLLAPSED_PROJECT_RAIL_MODE_KEY);
    return raw === "compact" || raw === "hidden"
      ? raw
      : COLLAPSED_PROJECT_RAIL_MODE_DEFAULT;
  } catch {
    return COLLAPSED_PROJECT_RAIL_MODE_DEFAULT;
  }
}

export function saveCollapsedProjectRailMode(value: CollapsedProjectRailMode) {
  try {
    localStorage.setItem(COLLAPSED_PROJECT_RAIL_MODE_KEY, value);
  } catch {
    // private mode / quota
  }
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<CollapsedProjectRailMode>(
      COLLAPSED_PROJECT_RAIL_MODE_CHANGE_EVENT,
      { detail: value },
    ),
  );
}

export function subscribeCollapsedProjectRailMode(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(
    COLLAPSED_PROJECT_RAIL_MODE_CHANGE_EVENT,
    onStoreChange,
  );
  return () =>
    window.removeEventListener(
      COLLAPSED_PROJECT_RAIL_MODE_CHANGE_EVENT,
      onStoreChange,
    );
}

export type ModelControls = "menu" | "beside";

export const MODEL_CONTROLS_DEFAULT: ModelControls = "menu";

/** Fired on `window` when the composer model controls setting flips. */
export const MODEL_CONTROLS_CHANGE_EVENT = "irgat:model-controls-change";

export function loadModelControls(): ModelControls {
  try {
    const raw = localStorage.getItem(MODEL_CONTROLS_KEY);
    if (raw === "menu" || raw === "beside") return raw;
    if (raw == null) {
      // Migrate the previous effort-control toggle: on means beside the picker.
      const legacy = localStorage.getItem(COMPOSER_EFFORT_VISIBLE_KEY);
      if (legacy === "1" || legacy === "true") return "beside";
    }
  } catch {
    // private mode / quota
  }
  return MODEL_CONTROLS_DEFAULT;
}

export function saveModelControls(value: ModelControls) {
  try {
    localStorage.setItem(MODEL_CONTROLS_KEY, value);
  } catch {
    // private mode / quota
  }
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<ModelControls>(MODEL_CONTROLS_CHANGE_EVENT, {
      detail: value,
    }),
  );
}

export function subscribeModelControls(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(MODEL_CONTROLS_CHANGE_EVENT, onStoreChange);
  return () =>
    window.removeEventListener(MODEL_CONTROLS_CHANGE_EVENT, onStoreChange);
}

export const COMPOSER_RUNNER_DEFAULT = true;

/** Fired on `window` when the composer mascot setting flips. */
export const COMPOSER_RUNNER_CHANGE_EVENT = "irgat:composer-runner-change";

export function loadComposerRunner(): boolean {
  return readFlag(COMPOSER_RUNNER_KEY) ?? COMPOSER_RUNNER_DEFAULT;
}

export function saveComposerRunner(value: boolean) {
  writeFlag(COMPOSER_RUNNER_KEY, value);
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<boolean>(COMPOSER_RUNNER_CHANGE_EVENT, { detail: value }),
  );
}

const NOTES_ENABLED_KEY = "irgat.notesEnabled";

export const NOTES_ENABLED_DEFAULT = true;

/** Fired on `window` when the Notes UI setting flips. */
export const NOTES_ENABLED_CHANGE_EVENT = "irgat:notes-enabled-change";

export function loadNotesEnabled(): boolean {
  return readFlag(NOTES_ENABLED_KEY) ?? NOTES_ENABLED_DEFAULT;
}

export function saveNotesEnabled(value: boolean) {
  writeFlag(NOTES_ENABLED_KEY, value);
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<boolean>(NOTES_ENABLED_CHANGE_EVENT, { detail: value }),
  );
}

export function subscribeNotesEnabled(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(NOTES_ENABLED_CHANGE_EVENT, onStoreChange);
  return () =>
    window.removeEventListener(NOTES_ENABLED_CHANGE_EVENT, onStoreChange);
}

const NEW_CHAT_WORKTREE_KEY = "irgat.newChatWorktree";

/** Fired on `window` when new chats change where they start. */
export const NEW_CHAT_WORKTREE_CHANGE_EVENT = "irgat:new-chat-worktree-change";

/** Whether a new chat in a git project starts in its own worktree rather
 * than the project's current checkout. Off by default. */
export function loadNewChatWorktree(): boolean {
  return readFlag(NEW_CHAT_WORKTREE_KEY) ?? false;
}

export function saveNewChatWorktree(value: boolean) {
  writeFlag(NEW_CHAT_WORKTREE_KEY, value);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(NEW_CHAT_WORKTREE_CHANGE_EVENT));
}

export function subscribeNewChatWorktree(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(NEW_CHAT_WORKTREE_CHANGE_EVENT, onStoreChange);
  return () =>
    window.removeEventListener(NEW_CHAT_WORKTREE_CHANGE_EVENT, onStoreChange);
}

const LOCAL_ENGINE_MODE_KEY = "irgat.localEngineMode";

/** Fired on `window` when the local engine is turned on or off. */
export const LOCAL_ENGINE_MODE_CHANGE_EVENT = "irgat:local-engine-mode-change";

/** Whether local Claude, Antigravity and Vibe chats run in the desktop's
 * bundled host instead of this window. Off by default until it replaces the
 * in-window adapters; turning it off falls straight back to them. */
export function loadLocalEngineMode(): boolean {
  return readFlag(LOCAL_ENGINE_MODE_KEY) ?? false;
}

export function saveLocalEngineMode(value: boolean) {
  writeFlag(LOCAL_ENGINE_MODE_KEY, value);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(LOCAL_ENGINE_MODE_CHANGE_EVENT));
}

export function subscribeLocalEngineMode(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(LOCAL_ENGINE_MODE_CHANGE_EVENT, onStoreChange);
  return () =>
    window.removeEventListener(LOCAL_ENGINE_MODE_CHANGE_EVENT, onStoreChange);
}

const IRGATS_ENABLED_KEY = "irgat.monosEnabled";

export const IRGATS_ENABLED_DEFAULT = true;

/** Fired on `window` when irgats are shown or hidden. */
export const IRGATS_ENABLED_CHANGE_EVENT = "irgat:irgats-enabled-change";

/** Whether irgats show in the title bar at all, across every project. */
export function loadIrgatsEnabled(): boolean {
  return readFlag(IRGATS_ENABLED_KEY) ?? IRGATS_ENABLED_DEFAULT;
}

export function saveIrgatsEnabled(value: boolean) {
  writeFlag(IRGATS_ENABLED_KEY, value);
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<boolean>(IRGATS_ENABLED_CHANGE_EVENT, { detail: value }),
  );
}

export function subscribeIrgatsEnabled(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(IRGATS_ENABLED_CHANGE_EVENT, onStoreChange);
  return () =>
    window.removeEventListener(IRGATS_ENABLED_CHANGE_EVENT, onStoreChange);
}

const IRGAT_MENU_BAR_KEY = "irgat.irgatMenuBarIcon";

/** Fired on `window` when the menu bar icon is shown or hidden. */
export const IRGAT_MENU_BAR_CHANGE_EVENT = "irgat:irgat-menu-bar-change";

export function loadIrgatMenuBarIcon(): boolean {
  return readFlag(IRGAT_MENU_BAR_KEY) ?? true;
}

export function saveIrgatMenuBarIcon(value: boolean) {
  writeFlag(IRGAT_MENU_BAR_KEY, value);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(IRGAT_MENU_BAR_CHANGE_EVENT));
}

export function subscribeIrgatMenuBarIcon(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(IRGAT_MENU_BAR_CHANGE_EVENT, onStoreChange);
  return () =>
    window.removeEventListener(IRGAT_MENU_BAR_CHANGE_EVENT, onStoreChange);
}

const QUICK_COMPOSER_ENABLED_KEY = "irgat.quickComposerEnabled";
const QUICK_COMPOSER_SHORTCUT_KEY = "irgat.quickComposerShortcut";

export const QUICK_COMPOSER_ENABLED_DEFAULT = true;

export function loadQuickComposerEnabled(): boolean {
  return readFlag(QUICK_COMPOSER_ENABLED_KEY) ?? QUICK_COMPOSER_ENABLED_DEFAULT;
}

export function saveQuickComposerEnabled(value: boolean) {
  writeFlag(QUICK_COMPOSER_ENABLED_KEY, value);
}

export function loadQuickComposerShortcut(): string {
  try {
    const value = localStorage.getItem(QUICK_COMPOSER_SHORTCUT_KEY);
    return value && isGlobalShortcut(value)
      ? value
      : QUICK_COMPOSER_DEFAULT_SHORTCUT;
  } catch {
    return QUICK_COMPOSER_DEFAULT_SHORTCUT;
  }
}

export function saveQuickComposerShortcut(value: string) {
  if (!isGlobalShortcut(value)) return;
  // Same conflict rules as every other row, so the separately stored Quick
  // Composer chord cannot claim a combination another command already owns.
  const shortcut = validateKeybindingShortcut(QUICK_COMPOSER_COMMAND, value);
  try {
    localStorage.setItem(QUICK_COMPOSER_SHORTCUT_KEY, shortcut);
  } catch {
    // private mode / quota
  }
}

const LIVE_AGENTS_ENABLED_KEY = "irgat.liveAgentsEnabled";

export const LIVE_AGENTS_ENABLED_DEFAULT = true;

/** Fired on `window` when the working-agents rail card setting flips. */
export const LIVE_AGENTS_ENABLED_CHANGE_EVENT =
  "irgat:live-agents-enabled-change";

export function loadLiveAgentsEnabled(): boolean {
  return readFlag(LIVE_AGENTS_ENABLED_KEY) ?? LIVE_AGENTS_ENABLED_DEFAULT;
}

export function saveLiveAgentsEnabled(value: boolean) {
  writeFlag(LIVE_AGENTS_ENABLED_KEY, value);
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<boolean>(LIVE_AGENTS_ENABLED_CHANGE_EVENT, {
      detail: value,
    }),
  );
}

export function subscribeLiveAgentsEnabled(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(LIVE_AGENTS_ENABLED_CHANGE_EVENT, onStoreChange);
  return () =>
    window.removeEventListener(LIVE_AGENTS_ENABLED_CHANGE_EVENT, onStoreChange);
}

const CLOSE_TO_TRAY_KEY = "irgat.closeToTray";

export const CLOSE_TO_TRAY_DEFAULT = true;

export function loadCloseToTray(): boolean {
  // Close to tray is Windows-only: nowhere else installs a tray icon.
  if (!IS_WIN) return false;
  return readFlag(CLOSE_TO_TRAY_KEY) ?? CLOSE_TO_TRAY_DEFAULT;
}

export function saveCloseToTray(value: boolean) {
  writeFlag(CLOSE_TO_TRAY_KEY, value);
}

const GRID_ARCADE_ENABLED_KEY = "irgat.gridArcadeEnabled";

export const GRID_ARCADE_ENABLED_DEFAULT = true;

/** Fired on `window` when the empty-session games setting flips. */
export const GRID_ARCADE_ENABLED_CHANGE_EVENT =
  "irgat:grid-arcade-enabled-change";

export function loadGridArcadeEnabled(): boolean {
  return readFlag(GRID_ARCADE_ENABLED_KEY) ?? GRID_ARCADE_ENABLED_DEFAULT;
}

export function saveGridArcadeEnabled(value: boolean) {
  writeFlag(GRID_ARCADE_ENABLED_KEY, value);
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<boolean>(GRID_ARCADE_ENABLED_CHANGE_EVENT, {
      detail: value,
    }),
  );
}

export function subscribeGridArcadeEnabled(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(GRID_ARCADE_ENABLED_CHANGE_EVENT, onStoreChange);
  return () =>
    window.removeEventListener(GRID_ARCADE_ENABLED_CHANGE_EVENT, onStoreChange);
}

const DIFF_VIEWER_KEY = "irgat.diffViewer";

export type DiffViewer = "editor" | "unified";

export const DIFF_VIEWER_DEFAULT: DiffViewer = "editor";

/** Fired on `window` when the working-tree diff layout flips. */
export const DIFF_VIEWER_CHANGE_EVENT = "irgat:diff-viewer-change";

function isDiffViewer(value: unknown): value is DiffViewer {
  return value === "editor" || value === "unified";
}

export function loadDiffViewer(): DiffViewer {
  try {
    const raw = localStorage.getItem(DIFF_VIEWER_KEY);
    return isDiffViewer(raw) ? raw : DIFF_VIEWER_DEFAULT;
  } catch {
    return DIFF_VIEWER_DEFAULT;
  }
}

export function saveDiffViewer(value: DiffViewer) {
  const next = isDiffViewer(value) ? value : DIFF_VIEWER_DEFAULT;
  try {
    localStorage.setItem(DIFF_VIEWER_KEY, next);
  } catch {
    // private mode / quota
  }
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<DiffViewer>(DIFF_VIEWER_CHANGE_EVENT, { detail: next }),
  );
}

export function subscribeDiffViewer(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(DIFF_VIEWER_CHANGE_EVENT, onStoreChange);
  return () =>
    window.removeEventListener(DIFF_VIEWER_CHANGE_EVENT, onStoreChange);
}

const FORMAT_ON_SAVE_KEY = "irgat.formatOnSave";

export const FORMAT_ON_SAVE_DEFAULT = true;

export function loadFormatOnSave(): boolean {
  return readFlag(FORMAT_ON_SAVE_KEY) ?? FORMAT_ON_SAVE_DEFAULT;
}

export function saveFormatOnSave(value: boolean) {
  writeFlag(FORMAT_ON_SAVE_KEY, value);
}

const AUTOSAVE_KEY = "irgat.autosave";
const AUTOSAVE_CHANGE_EVENT = "irgat:autosave-change";

export const AUTOSAVE_DEFAULT = false;

export function loadAutosave(): boolean {
  return readFlag(AUTOSAVE_KEY) ?? AUTOSAVE_DEFAULT;
}

export function saveAutosave(value: boolean): boolean {
  writeFlag(AUTOSAVE_KEY, value);
  const saved = loadAutosave();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(AUTOSAVE_CHANGE_EVENT));
  }
  return saved;
}

export function subscribeAutosave(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === AUTOSAVE_KEY) onStoreChange();
  };
  window.addEventListener(AUTOSAVE_CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(AUTOSAVE_CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStorage);
  };
}

const CLAUDE_HOOKS_KEY = "irgat.claudeHooks";

export const CLAUDE_HOOKS_DEFAULT = true;

export function loadClaudeHooks(): boolean {
  return readFlag(CLAUDE_HOOKS_KEY) ?? CLAUDE_HOOKS_DEFAULT;
}

export function saveClaudeHooks(value: boolean) {
  writeFlag(CLAUDE_HOOKS_KEY, value);
}

const IDLE_AGENT_LIMIT_KEY = "irgat.idleAgentLimit";

/** How many finished conversations keep their agent CLI warm. */
export const IDLE_AGENT_LIMITS = [0, 1, 2, 3, 5] as const;
export type IdleAgentLimit = (typeof IDLE_AGENT_LIMITS)[number];
export const IDLE_AGENT_LIMIT_DEFAULT: IdleAgentLimit = 3;

export function loadIdleAgentLimit(): IdleAgentLimit {
  try {
    const raw = Number(localStorage.getItem(IDLE_AGENT_LIMIT_KEY) ?? NaN);
    return (
      IDLE_AGENT_LIMITS.find((limit) => limit === raw) ??
      IDLE_AGENT_LIMIT_DEFAULT
    );
  } catch {
    return IDLE_AGENT_LIMIT_DEFAULT;
  }
}

export function saveIdleAgentLimit(value: IdleAgentLimit) {
  try {
    localStorage.setItem(IDLE_AGENT_LIMIT_KEY, String(value));
  } catch {
    // private mode / quota
  }
}

const CTRL = IS_MAC ? "⌃" : "Ctrl+";

export type KeybindingRow = {
  command: string;
  keys: string;
  when: string;
};

/**
 * Mirrors the bindings we actually handle: the native menu accelerators in
 * `src-tauri/src/menu.rs`, `tabCommand`, the window key handler in App, and
 * focused surface handlers such as the draft composer workspace toggle.
 */
export const KEYBINDINGS: KeybindingRow[] = [
  { command: "App: Settings", keys: `${MOD},`, when: "Always" },
  { command: "App: Search", keys: `${MOD}K`, when: "Always" },
  { command: "App: Go to File", keys: `${MOD}P`, when: "Always" },
  { command: "App: Command Palette", keys: `${MOD}${SHIFT}P`, when: "Always" },
  { command: "App: Find in Files", keys: `${MOD}${SHIFT}F`, when: "Always" },
  { command: "App: Open Project", keys: `${MOD}O`, when: "Always" },
  { command: "App: New Window", keys: `${MOD}${SHIFT}N`, when: "Always" },
  { command: "App: New Chat", keys: `${MOD}${SHIFT}H`, when: "Always" },
  ...(IS_MAC
    ? [
        {
          command: "App: Quick Composer",
          keys: `${MOD}${SHIFT}Space`,
          when: "Anywhere",
        },
      ]
    : []),
  { command: "App: Toggle Sidebar", keys: `${MOD}B`, when: "Always" },
  {
    command: "App: Toggle Session Sidebar",
    keys: `${MOD}${SHIFT}B`,
    when: "Always",
  },
  { command: "App: Switch Model", keys: `${MOD}.`, when: "Always" },
  { command: "App: Toggle Irgat", keys: `${MOD}I`, when: "Project with a irgat" },
  {
    command: "Composer: Toggle Workspace",
    keys: `${MOD}${SHIFT}G`,
    when: "Draft session composer",
  },
  { command: "Composer: Dictate", keys: `${MOD}${SHIFT}E`, when: "Composer" },
  {
    command: "Composer: Voice Mode",
    keys: `${MOD}${SHIFT}L`,
    when: "Composer",
  },
  { command: "View: Reload", keys: `${MOD}${SHIFT}R`, when: "Always" },
  { command: "View: Zoom In", keys: `${MOD}+`, when: "Always" },
  { command: "View: Zoom Out", keys: `${MOD}-`, when: "Always" },
  { command: "View: Reset Zoom", keys: `${MOD}0`, when: "Always" },
  { command: "Tab: New", keys: `${MOD}T`, when: "Always" },
  { command: "Tab: Close Others", keys: `${MOD}${ALT}T`, when: "Always" },
  { command: "Tab: Close All", keys: `${MOD}${SHIFT}W`, when: "Always" },
  { command: "Tab: Next", keys: `${MOD}${SHIFT}]`, when: "Always" },
  { command: "Tab: Previous", keys: `${MOD}${SHIFT}[`, when: "Always" },
  { command: "Tab: Cycle Next", keys: `${CTRL}Tab`, when: "Always" },
  {
    command: "Tab: Cycle Previous",
    keys: `${CTRL}${SHIFT}Tab`,
    when: "Always",
  },
  { command: "Tab: Back", keys: `${MOD}[`, when: "Always" },
  { command: "Tab: Forward", keys: `${MOD}]`, when: "Always" },
  { command: "Tab: Activate 1–8", keys: `${MOD}1 … ${MOD}8`, when: "Always" },
  { command: "Tab: Activate Last", keys: `${MOD}9`, when: "Always" },
  {
    command: "Session: Archive",
    keys: `${MOD}${SHIFT}A`,
    when: "sessionFocus && !overlay",
  },
  {
    command: "Session: Previous",
    keys: `${MOD}${SHIFT}↑`,
    when: "!overlay && (!textFocus || emptyComposer)",
  },
  {
    command: "Session: Next",
    keys: `${MOD}${SHIFT}↓`,
    when: "!overlay && (!textFocus || emptyComposer)",
  },
  {
    command: "Session: Previous in Current Tab",
    keys: `${MOD}↑`,
    when: "!overlay && (!textFocus || emptyComposer)",
  },
  {
    command: "Session: Next in Current Tab",
    keys: `${MOD}↓`,
    when: "!overlay && (!textFocus || emptyComposer)",
  },
  {
    command: "Project: Previous",
    keys: `${MOD}${SHIFT}←`,
    when: "!overlay && (!textFocus || emptyComposer)",
  },
  {
    command: "Project: Next",
    keys: `${MOD}${SHIFT}→`,
    when: "!overlay && (!textFocus || emptyComposer)",
  },
  { command: "Pane: Close", keys: `${MOD}W`, when: "Always" },
  { command: "Pane: Split Right", keys: `${MOD}D`, when: "!editorFocus" },
  {
    command: "Pane: Split Down",
    keys: `${MOD}${SHIFT}D`,
    when: "!editorFocus",
  },
  { command: "Pane: Focus Left", keys: `${MOD}${ALT}←`, when: "Always" },
  { command: "Pane: Focus Right", keys: `${MOD}${ALT}→`, when: "Always" },
  { command: "Pane: Focus Up", keys: `${MOD}${ALT}↑`, when: "Always" },
  { command: "Pane: Focus Down", keys: `${MOD}${ALT}↓`, when: "Always" },
  { command: "Terminal: New", keys: `${MOD}\``, when: "Always" },
  { command: "Terminal: New Tab", keys: `${MOD}${SHIFT}\``, when: "Always" },
  { command: "Terminal: Toggle Dock", keys: `${MOD}J`, when: "Always" },
  { command: "Editor: Find", keys: `${MOD}F`, when: "editorFocus" },
  { command: "Editor: Replace", keys: `${MOD}${ALT}F`, when: "editorFocus" },
];

const KEYBINDING_OVERRIDES_KEY = "irgat.keybindingOverrides";
const KEYBINDINGS_CHANGE_EVENT = "irgat:keybindings-change";

export type KeybindingOverride = {
  disabled?: boolean;
  shortcut?: string;
};

export type KeybindingOverrides = Record<string, KeybindingOverride>;

const VALID_COMMANDS = new Set(KEYBINDINGS.map((row) => row.command));

const KEY_CODES: Record<string, string> = {
  " ": "Space",
  Enter: "Enter",
  Space: "Space",
  Tab: "Tab",
  "`": "Backquote",
  "[": "BracketLeft",
  "]": "BracketRight",
  ",": "Comma",
  ".": "Period",
  "+": "Equal",
  "-": "Minus",
  "\\": "Backslash",
  "↑": "ArrowUp",
  "↓": "ArrowDown",
  "←": "ArrowLeft",
  "→": "ArrowRight",
};

const DISPLAY_MODIFIERS: [string, string][] = IS_MAC
  ? [
      ["⌘", "Command"],
      ["⌃", "Control"],
      ["⌥", "Option"],
      ["⇧", "Shift"],
    ]
  : [
      ["Ctrl+", "Control"],
      ["Alt+", "Option"],
      ["Shift+", "Shift"],
    ];

const QUICK_COMPOSER_COMMAND = "App: Quick Composer";
const ACTIVATE_RANGE_COMMAND = "Tab: Activate 1–8";

/**
 * Every chord a command owns by default, in stored form. Grouped rows expand
 * to one chord per key so a rebind can never shadow a working shortcut.
 */
function defaultShortcutsFor(command: string): string[] {
  const row = KEYBINDINGS.find((entry) => entry.command === command);
  if (!row) return [];
  let rest = row.keys;
  const modifiers: string[] = [];
  for (const [display, modifier] of DISPLAY_MODIFIERS) {
    if (rest.startsWith(display)) {
      modifiers.push(modifier);
      rest = rest.slice(display.length);
    }
  }
  const chords = (code: string) => {
    const value = canonicalShortcut(
      modifiers.length ? [...modifiers, code].join("+") : code,
    );
    return value ? [value] : [];
  };
  if (row.keys.includes("…")) {
    return [1, 2, 3, 4, 5, 6, 7, 8].flatMap((digit) => chords(`Digit${digit}`));
  }
  if (/^[A-Za-z]$/.test(rest)) return chords(`Key${rest.toUpperCase()}`);
  if (/^[0-9]$/.test(rest)) return chords(`Digit${rest}`);
  if (KEY_CODES[rest]) return chords(KEY_CODES[rest]);
  if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(rest)) return chords(rest);
  return [];
}

/** Chord to owning command, covering defaults, live overrides and Quick Composer. */
function shortcutOwners(): Map<string, string> {
  const owners = new Map<string, string>();
  for (const row of KEYBINDINGS) {
    // The Quick Composer chord is stored separately from the table.
    const chords =
      row.command === QUICK_COMPOSER_COMMAND
        ? [loadQuickComposerShortcut()]
        : defaultShortcutsFor(row.command);
    for (const chord of chords) owners.set(chord, row.command);
  }
  for (const [command, override] of Object.entries(loadKeybindingOverrides())) {
    if (override.shortcut) owners.set(override.shortcut, command);
  }
  return owners;
}

function validateShortcut(command: string, shortcut: string): string {
  const canonical = canonicalShortcut(shortcut);
  if (!canonical) throw new Error("That combination is not a valid shortcut");
  if (command === ACTIVATE_RANGE_COMMAND && !/Digit[1-8]$/.test(canonical)) {
    throw new Error("Tab: Activate 1–8 needs a number key from 1 to 8");
  }
  return canonical;
}

/** Shared by both save paths so no chord can be claimed twice. */
export function validateKeybindingShortcut(
  command: string,
  shortcut: string,
): string {
  const canonical = validateShortcut(command, shortcut);
  const owner = shortcutOwners().get(canonical);
  if (owner && owner !== command) {
    throw new Error(`Already used by ${owner}`);
  }
  return canonical;
}

let cacheStorage: Storage | null = null;
let cacheRaw: string | null = null;
let cacheValue: KeybindingOverrides = {};

function parseKeybindingOverrides(raw: string | null): KeybindingOverrides {
  const value = JSON.parse(raw ?? "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const next: KeybindingOverrides = {};
  for (const [command, entry] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (!VALID_COMMANDS.has(command) || !entry || typeof entry !== "object")
      continue;
    const override = entry as { disabled?: unknown; shortcut?: unknown };
    const disabled = override.disabled === true;
    const shortcut =
      typeof override.shortcut === "string"
        ? (canonicalShortcut(override.shortcut) ?? undefined)
        : undefined;
    if (shortcut) next[command] = { shortcut };
    else if (disabled) next[command] = { disabled: true };
  }
  return next;
}

/** Cached per raw value: this runs several times on every keydown. Returns a fresh object. */
export function loadKeybindingOverrides(): KeybindingOverrides {
  try {
    const storage = localStorage;
    const raw = storage.getItem(KEYBINDING_OVERRIDES_KEY);
    if (cacheStorage === storage && cacheRaw === raw) return { ...cacheValue };
    const next = parseKeybindingOverrides(raw);
    cacheStorage = storage;
    cacheRaw = raw;
    cacheValue = next;
    return { ...next };
  } catch {
    return {};
  }
}

export function saveKeybindingOverride(
  command: string,
  override: KeybindingOverride,
): KeybindingOverrides {
  const next = loadKeybindingOverrides();
  if (override.disabled) next[command] = { disabled: true };
  else if (override.shortcut) {
    const shortcut = validateKeybindingShortcut(command, override.shortcut);
    next[command] = { shortcut };
  } else delete next[command];
  try {
    if (Object.keys(next).length) {
      localStorage.setItem(KEYBINDING_OVERRIDES_KEY, JSON.stringify(next));
    } else {
      localStorage.removeItem(KEYBINDING_OVERRIDES_KEY);
    }
  } catch {
    throw new Error("Could not save shortcuts");
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(KEYBINDINGS_CHANGE_EVENT));
  }
  return next;
}

export type ShortcutEvent = Pick<KeyboardEvent, "code"> &
  Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

export function shortcutMatches(
  shortcut: string,
  event: ShortcutEvent,
): boolean {
  // Copy the fields: real keyboard events expose modifiers as prototype
  // accessors, so spreading the event would silently drop all of them.
  return (
    shortcutFromKeyEvent({
      code: event.code,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
    }) === shortcut
  );
}

export function matchCustomKeybinding(event: ShortcutEvent): string | null {
  for (const [command, override] of Object.entries(loadKeybindingOverrides())) {
    if (override.shortcut && shortcutMatches(override.shortcut, event)) {
      return command;
    }
  }
  return null;
}

export function keybindingPressed(
  command: string,
  event: ShortcutEvent,
  defaultMatch: boolean,
): boolean {
  const override = loadKeybindingOverrides()[command];
  if (override?.disabled) return false;
  if (override?.shortcut) return shortcutMatches(override.shortcut, event);
  return defaultMatch;
}

export function keybindingShortcutLabel(
  command: string,
  fallback: string,
): string | null {
  const override = loadKeybindingOverrides()[command];
  if (override?.disabled) return null;
  return override?.shortcut
    ? quickComposerShortcutLabel(override.shortcut)
    : fallback;
}

export function keybindingShortcutTokens(
  command: string,
  fallback: string,
): string | null {
  const override = loadKeybindingOverrides()[command];
  if (override?.disabled) return null;
  return override?.shortcut ? shortcutTokens(override.shortcut) : fallback;
}

export function subscribeKeybindings(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEYBINDING_OVERRIDES_KEY) onStoreChange();
  };
  window.addEventListener(KEYBINDINGS_CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(KEYBINDINGS_CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function currentKeybindings(
  overrides: KeybindingOverrides = loadKeybindingOverrides(),
): KeybindingRow[] {
  return KEYBINDINGS.map((row) => {
    if (row.command === "App: Quick Composer") {
      return {
        ...row,
        keys: loadQuickComposerEnabled()
          ? quickComposerShortcutLabel(loadQuickComposerShortcut())
          : "Disabled",
      };
    }
    const override = overrides[row.command];
    return {
      ...row,
      keys: override?.disabled
        ? "Disabled"
        : override?.shortcut
          ? quickComposerShortcutLabel(override.shortcut)
          : row.keys,
    };
  });
}

export function filterKeybindings(
  rows: KeybindingRow[],
  query: string,
): KeybindingRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return rows;
  return rows.filter(
    (row) =>
      row.command.toLowerCase().includes(needle) ||
      row.keys.toLowerCase().includes(needle) ||
      row.when.toLowerCase().includes(needle),
  );
}
