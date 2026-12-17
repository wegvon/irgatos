import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("src/styles/abotix/comms.css", "utf8");

/** Every selector in the sheet, comments and at-rule preludes left out. */
function selectorsOf(source: string): string[] {
  const selectors: string[] = [];
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of clean.matchAll(/([^{};]+)\{/g)) {
    const prelude = match[1].trim();
    if (prelude.startsWith("@")) continue;
    // Split on top-level commas only: `:is(a, b)` stays one selector.
    let depth = 0;
    let start = 0;
    for (let at = 0; at < prelude.length; at++) {
      const char = prelude[at];
      if (char === "(") depth++;
      else if (char === ")") depth--;
      else if (char === "," && depth === 0) {
        selectors.push(prelude.slice(start, at).trim());
        start = at + 1;
      }
    }
    selectors.push(prelude.slice(start).trim());
  }
  return selectors;
}

describe("abotix/comms.css", () => {
  const selectors = selectorsOf(css);

  it("keeps every rule behind html.ui-abotix", () => {
    expect(selectors.length).toBeGreaterThan(20);
    for (const selector of selectors) {
      expect(selector, selector).toMatch(/^html\.ui-abotix(?![\w-])/);
    }
  });

  it("is loaded by abotix.css", () => {
    const abotix = readFileSync("src/styles/abotix.css", "utf8");
    expect(abotix).toMatch(/@import "\.\/abotix\/comms\.css";/);
  });

  it("targets hooks the screens still render", () => {
    // The sheet styles nothing if a component stops emitting its hook.
    const hooks: Record<string, string[]> = {
      "src/features/mail/ui/MailView.tsx": [
        "data-abx-mail-list",
        "data-abx-thread",
        "data-abx-reader",
        "data-abx-card",
      ],
      "src/features/mail/ui/MailMessageCard.tsx": ["data-abx-message", "data-mine"],
      "src/features/inbox/ui/InboxView.tsx": [
        "data-abx-inbox-list",
        "data-abx-item",
        "data-unseen",
        "data-abx-label",
      ],
      "src/features/reminders/ui/ReminderRow.tsx": [
        "data-reminder-row",
        "data-completed",
        "data-abx-due",
        "data-overdue",
      ],
      "src/features/reminders/ui/RemindersQuickAdd.tsx": ["data-reminders-quick-add"],
      "src/features/feed/ui/FeedView.tsx": [
        "data-abx-feed-side",
        "data-abx-filter",
        "data-abx-post",
      ],
    };
    for (const [file, names] of Object.entries(hooks)) {
      const source = readFileSync(file, "utf8");
      for (const name of names) {
        expect(source, `${file} ${name}`).toContain(name);
        expect(css, name).toContain(`[${name}`);
      }
    }
  });

  it("covers Mail, Inbox, Reminders and Feed", () => {
    for (const hook of ["[data-abx-thread]", "[data-abx-item]", "[data-reminder-row]", "[data-abx-post]"]) {
      expect(selectors.some((s) => s.includes(hook)), hook).toBe(true);
    }
  });
});
