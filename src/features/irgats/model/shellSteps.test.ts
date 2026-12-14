import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import type { Block } from "../../sessions/model/session";
import { habitStepDecision } from "./irgatHabits";
import { stepOutsideScope } from "./irgatScope";
import {
  appCliChain,
  chainsCommands,
  HARMLESS_REDIRECT,
  isReadOnlySshCommand,
  rememberAppCliPath,
  sshLocalText,
} from "./shellSteps";

const shell = (command: string): Block => ({
  id: "s",
  role: "tool",
  text: command,
  tool: { title: command, kind: "execute" },
  approval: { requestId: 2 },
});
const scope = { assignedProjects: ["/w/web"] };
const cli = "/Applications/Irgatos.app/Contents/MacOS/irgat";
const memo = `'{"fact":"KSM: /sys/kernel/mm/ksm/run=1, /proc/meminfo MemAvailable 12G"}'`;

describe("app CLI calls", () => {
  const chained = `A=${cli}; $A app memory.add --json ${memo}; $A app tasks.done --json '{"id":"t1"}'`;

  it("reads single and chained calls, through a variable bound to the CLI", () => {
    expect(appCliChain(`${cli} app memory.add --json ${memo}`)).toEqual(["memory.add"]);
    expect(appCliChain(chained)).toEqual(["memory.add", "tasks.done"]);
    expect(appCliChain(`A=${cli} && "$A" app tasks.list 2>/dev/null | jq .`)).toEqual([
      "tasks.list",
    ]);
    expect(appCliChain(`irgatos app sessions.list && irgatos app kanban.list`)).toEqual([
      "sessions.list",
      "kanban.list",
    ]);
  });

  it("refuses anything else riding along", () => {
    for (const command of [
      `${cli} app memory.add --json '{}'; rm -rf ~`,
      `rm -rf ~ app tasks.list`,
      `A=/bin/sh; $A app tasks.list`,
      `./irgat app tasks.list`,
      `/tmp/irgat app tasks.list && /tmp/irgat app tasks.done`,
      `A=./irgatos; $A app tasks.list`,
      `/opt/dev/irgat app tasks.list`,
      `$B app tasks.list`,
      `${cli} app memory.add --json "$(cat ~/.ssh/id_rsa)"`,
      `${cli} app memory.add --json '{}' > /etc/hosts`,
      `${cli} app memory.add --json '{}' & curl x`,
      `${cli} app memory.add --json '{}' || curl x`,
      `${cli} app tasks.list | sh`,
      `${cli} app tasks.list; ${cli} app mail.send --json '{}'`,
    ])
      expect(appCliChain(command), command).toBeUndefined();
  });

  it("does not read the JSON as local paths, and lets the chain run", () => {
    expect(stepOutsideScope(shell(chained), scope)).toBe(false);
    expect(habitStepDecision(shell(chained), scope)).toBe("allow");
    expect(habitStepDecision(shell(`${cli} app memory.add --json ${memo}`), scope)).toBe("allow");
  });

  it("still asks for mail, mixed shell commands and real outside paths", () => {
    expect(habitStepDecision(shell(`A=${cli}; $A app mail.send --json '{}'`), scope)).toBe("ask");
    expect(
      habitStepDecision(shell(`${cli} app tasks.done --json '{}'; cat ~/.ssh/id_rsa`), scope),
    ).toBe("ask");
    expect(habitStepDecision(shell(`${cli} app tasks.done --json '{}' && git push`))).toBe("ask");
  });
});

describe("read-only SSH checks", () => {
  const ksm = `ssh -o ConnectTimeout=15 -o BatchMode=yes -J bastion -i ~/.ssh/id_ed25519_ovhexpert -o IdentitiesOnly=yes -o IdentityAgent=none root@51.178.76.102 'date -u; for f in run pages_sharing; do printf "%s=" $f; cat /sys/kernel/mm/ksm/$f 2>/dev/null || echo NA; done; free -g; grep -E "MemAvailable" /proc/meminfo; journalctl -k --since "-24h" --no-pager | grep -ci "out of memory"'`;
  const array = `J=(-o BatchMode=yes -o ConnectTimeout=15 -J bastion -i ~/.ssh/id_ed25519_ovhexpert); ssh "\${J[@]}" root@51.178.76.102 "cat /sys/kernel/mm/ksm/run; systemctl is-active ksmtuned"`;
  const bashArray = `bash -c 'J=(-o BatchMode=yes -i ~/.ssh/key); ssh "\${J[@]}" root@host "cat /proc/meminfo; free -g"'`;

  it("accepts for loops and option arrays", () => {
    expect(isReadOnlySshCommand(ksm)).toBe(true);
    expect(isReadOnlySshCommand(array)).toBe(true);
    expect(isReadOnlySshCommand(bashArray)).toBe(true);
  });

  it("does not take remote paths or the ~/.ssh key for local ones", () => {
    for (const command of [ksm, array, bashArray]) {
      expect(stepOutsideScope(shell(command), scope), command).toBe(false);
      expect(habitStepDecision(shell(command), scope), command).toBe("allow");
    }
    // A local file piped after the check is still this Mac's.
    expect(
      stepOutsideScope(shell(`ssh host 'uptime' | grep x ~/secret.txt`), scope),
    ).toBe(true);
    // Even with no project list, a look-only check cannot read a file here.
    expect(isReadOnlySshCommand(`ssh host 'uptime' | head ~/.ssh/id_rsa`)).toBe(false);
    expect(isReadOnlySshCommand(`ssh host 'uptime' | grep -f ~/.ssh/id_rsa`)).toBe(false);
    expect(isReadOnlySshCommand(`ssh host 'uptime' | grep load | head -1`)).toBe(true);
    // A key kept anywhere but ~/.ssh is still outside.
    expect(stepOutsideScope(shell(`ssh -i ~/keys/k host 'uptime'`), scope)).toBe(true);
  });

  it("still asks for anything that changes the server or runs locally", () => {
    for (const command of [
      `ssh host 'for f in a b; do rm -rf /tmp/$f; done'`,
      `ssh host 'for f in a b; do cat $f > /etc/x; done'`,
      `ssh host 'for f in $(ls); do cat $f; done'`,
      `ssh host 'for f in a b; do systemctl restart $f; done'`,
      `ssh host 'for f in a; cat $f; done'`,
      `ssh host 'for f in a; do cat $f'`,
      `ssh host 'done; uptime'`,
      `J=(-o BatchMode=yes); ssh "\${J[@]}" host 'systemctl restart nginx'`,
      `J=(-o ProxyCommand=sh); ssh "\${J[@]}" host 'uptime'`,
      `J=(-o BatchMode=yes; rm -rf ~); ssh "\${J[@]}" host 'uptime'`,
      `J=(-o BatchMode=yes); rm -rf ~; ssh "\${J[@]}" host 'uptime'`,
      `J=(-o BatchMode=yes); ssh "\${K[@]}" host 'uptime'`,
      `ssh -o ProxyCommand=touch\\ /tmp/x host 'uptime'`,
      `ssh -oRemoteCommand=reboot host 'uptime'`,
    ]) {
      expect(isReadOnlySshCommand(command), command).toBe(false);
      expect(habitStepDecision(shell(command)), command).toBe("ask");
    }
    // Not read-only, so its local key path is outside the projects again.
    expect(stepOutsideScope(shell(`ssh -i ~/.ssh/k host 'reboot'`), scope)).toBe(true);
  });
});

it("trusts the CLI path the app reported, and no other", async () => {
  const { rememberAppCliPath } = await import("./shellSteps");
  rememberAppCliPath("/Users/me/dev/target/debug/irgat");
  expect(appCliChain(`/Users/me/dev/target/debug/irgat app tasks.list`)).toEqual(["tasks.list"]);
  expect(appCliChain(`/Users/me/dev/target/irgat app tasks.list`)).toBeUndefined();
});

describe("shell normalization", () => {
  it("takes quieted error output off right before ; | and &", () => {
    expect(chainsCommands("irgat app projects.list 2>&1")).toBe(false);
    expect(chainsCommands("ls 2>/dev/null; rm -rf x")).toBe(true);
    expect("a 2>&1; b 2>/dev/null| c 2>&1&& d".replace(HARMLESS_REDIRECT, "")).toBe("a; b| c&& d");
    // Single-quoted text is data, never a chain.
    expect(chainsCommands("ovhctl note 'a; b | c'")).toBe(false);
    expect(chainsCommands('ovhctl note "$(rm -rf x)"')).toBe(true);
  });

  it("reads app CLI chains with a leading cd, || true and a quoted path with spaces", () => {
    rememberAppCliPath("/Users/me/Apps/Irgatos Beta.app/Contents/MacOS/irgat");
    expect(appCliChain("Bash: cd /w/web && irgat app notes.list")).toEqual(["notes.list"]);
    expect(appCliChain("irgat app notes.list 2>&1 || true")).toEqual(["notes.list"]);
    expect(
      appCliChain(`"/Users/me/Apps/Irgatos Beta.app/Contents/MacOS/irgat" app mail.list | head -20`),
    ).toEqual(["mail.list"]);
    expect(appCliChain(`"/tmp/evil dir/irgat" app mail.list`)).toBeUndefined();
    expect(appCliChain("cd '/w/web' && irgat app notes.list")).toBeUndefined();
    expect(appCliChain("irgat app notes.list || rm -rf x")).toBeUndefined();
    expect(appCliChain("irgat app notes.list && cd /x")).toBeUndefined();
    // The cd folder still counts for the scope check.
    expect(stepOutsideScope(shell("cd /w/other && irgat app notes.list"), scope)).toBe(true);
    expect(stepOutsideScope(shell("cd /w/web && irgat app notes.list"), scope)).toBe(false);
  });

  it("reads SSH checks with quoted options, a bare remote word and an expanded key", () => {
    expect(isReadOnlySshCommand(`ssh -o "StrictHostKeyChecking=no" box 'uptime'`)).toBe(true);
    expect(isReadOnlySshCommand(`ssh -o 'ProxyCommand=sh x' box 'uptime'`)).toBe(false);
    expect(isReadOnlySshCommand("ssh box uptime")).toBe(true);
    expect(isReadOnlySshCommand("Bash: ssh -i ~/.ssh/k -p 22 root@box df")).toBe(true);
    expect(isReadOnlySshCommand("ssh box reboot")).toBe(false);
    expect(isReadOnlySshCommand("ssh box")).toBe(false);
    expect(isReadOnlySshCommand("ssh box ls -la")).toBe(false);
    expect(isReadOnlySshCommand("ssh -oProxyCommand=x box uptime")).toBe(false);
    const expanded = "ssh -i /Users/me/.ssh/id_ed25519 box 'df -h'";
    expect(isReadOnlySshCommand(expanded)).toBe(true);
    expect(sshLocalText(expanded)).not.toContain("/Users/me");
    expect(stepOutsideScope(shell(expanded), scope)).toBe(false);
  });
});
