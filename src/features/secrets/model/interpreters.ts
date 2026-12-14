/** Shells and interpreters run any script they get, so they are never allowed always (mirrors run.rs). */
const INTERPRETERS = new Set([
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "env", "xargs", "node", "deno", "bun",
  "python", "python3", "perl", "ruby", "php", "osascript", "lua", "tclsh", "awk", "cmd",
  "powershell", "pwsh", "wscript", "cscript",
]);

export function runsAnyScript(program: string) {
  return INTERPRETERS.has(program.toLowerCase());
}
