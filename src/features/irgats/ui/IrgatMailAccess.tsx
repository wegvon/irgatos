import { useEffect, useState, useSyncExternalStore } from "react";
import {
  accountLabel,
  connectionName,
  loadMailAccounts,
  type MailAccount,
} from "../../mail/model/mail";
import {
  findIrgat,
  irgatMailAccess,
  saveIrgatMailAccess,
  subscribeIrgats,
  type IrgatMailAccess as MailAccess,
} from "../model/irgat";
import { SwitchRow } from "./irgatPanelParts";

/** The three answers, in the order the settings offer them. */
const MODES: { mode: MailAccess["mode"]; label: string; description: string }[] =
  [
    {
      mode: "all",
      label: "All mailboxes",
      description: "Every mailbox you connect to Mail, now and later.",
    },
    {
      mode: "selected",
      label: "Selected mailboxes",
      description: "Only the mailboxes you tick below.",
    },
    {
      mode: "none",
      label: "No mail access",
      description: "It cannot read or draft mail at all.",
    },
  ];

/** What a mailbox row says under the address. */
function mailboxNote(account: MailAccount): string {
  if (account.provider === "imap") return "Read over IMAP, sent over SMTP.";
  if (account.id === accountLabel(account))
    return "Signed in with Gmail on this Mac.";
  return account.email ? `Through ${connectionName(account.id)}.` : "Connected to Mail.";
}

/** A quiet tag that tells an IMAP mailbox from a Gmail one at a glance. */
function ProviderPill({ provider }: { provider: string }) {
  const label =
    provider === "imap" ? "IMAP" : provider === "gmail" ? "Gmail" : provider;
  return (
    <span
      data-mail-provider={provider}
      className="shrink-0 rounded-full border border-stroke px-1.5 text-[10px] leading-4 text-content/45"
    >
      {label}
    </span>
  );
}

/**
 * Which of the user's mailboxes a Irgat may reach. The app enforces it in
 * Rust, so it cannot read or draft in a mailbox that is not ticked here,
 * whatever its instructions say. It can never send either way.
 */
export function IrgatMailAccess({ irgatId }: { irgatId: string }) {
  // The roster changes from a tick here and from the Irgat's own turns.
  const stored = useSyncExternalStore(subscribeIrgats, () =>
    JSON.stringify(irgatMailAccess(findIrgat(irgatId))),
  );
  const access = JSON.parse(stored) as MailAccess;
  const [accounts, setAccounts] = useState<MailAccount[] | null>(null);
  const [unreadable, setUnreadable] = useState(false);

  // Connected mailboxes only matter once a selection is possible.
  useEffect(() => {
    if (access.mode !== "selected") return;
    let live = true;
    setUnreadable(false);
    loadMailAccounts(false)
      .then((found) => {
        if (live) setAccounts(Array.isArray(found) ? found : []);
      })
      .catch(() => {
        if (!live) return;
        setAccounts([]);
        setUnreadable(true);
      });
    return () => {
      live = false;
    };
  }, [access.mode]);

  const chosen = access.mode === "selected" ? access.accounts : [];
  const connected = accounts ?? [];
  const known = new Set(
    connected.flatMap((account) => [
      account.id.toLowerCase(),
      account.email.toLowerCase(),
    ]),
  );
  // A mailbox picked earlier and disconnected since stays listed, so it can
  // be taken off instead of sitting out of sight.
  const missing = chosen.filter((account) => !known.has(account.toLowerCase()));
  const choose = (mode: MailAccess["mode"]) => {
    if (mode === access.mode) return;
    saveIrgatMailAccess(
      irgatId,
      mode === "selected" ? { mode, accounts: [] } : { mode },
    );
  };
  /** Ticks or unticks a mailbox, whichever of its names is stored. */
  const toggle = (account: MailAccount | string, on: boolean) => {
    const names = typeof account === "string" ? [account] : [account.id, account.email];
    const keys = new Set(names.filter(Boolean).map((name) => name.toLowerCase()));
    const kept = chosen.filter((name) => !keys.has(name.toLowerCase()));
    const allowed = typeof account === "string" ? account : account.id;
    saveIrgatMailAccess(irgatId, {
      mode: "selected",
      accounts: on ? [...kept, allowed] : kept,
    });
  };
  const ticked = (account: MailAccount) =>
    chosen.some(
      (name) =>
        name.toLowerCase() === account.id.toLowerCase() ||
        (!!account.email && name.toLowerCase() === account.email.toLowerCase()),
    );

  return (
    <div className="flex flex-col divide-y divide-stroke" data-irgat-mail-access>
      <div
        role="radiogroup"
        aria-label="Mail access"
        className="flex flex-col divide-y divide-stroke"
      >
        {MODES.map((entry) => (
          <button
            key={entry.mode}
            type="button"
            role="radio"
            aria-checked={access.mode === entry.mode}
            onClick={() => choose(entry.mode)}
            className="flex min-h-12 items-start gap-3 px-3 py-2 text-left hover:bg-content/5"
          >
            <span
              aria-hidden
              className={`mt-1 grid size-3.5 shrink-0 place-items-center rounded-full border ${
                access.mode === entry.mode
                  ? "border-accent"
                  : "border-content/25"
              }`}
            >
              {access.mode === entry.mode ? (
                <span className="size-2 rounded-full bg-accent" />
              ) : null}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-[13px] leading-5 text-content/90">
                {entry.label}
              </span>
              <span className="text-[12px] leading-5 text-content/40">
                {entry.description}
              </span>
            </span>
          </button>
        ))}
      </div>
      {access.mode === "selected" ? (
        accounts === null ? (
          <p className="px-3 py-2 text-[12px] leading-5 text-content/40">
            Looking for your mailboxes…
          </p>
        ) : connected.length === 0 && missing.length === 0 ? (
          <p className="px-3 py-2 text-[12px] leading-5 text-content/40">
            {unreadable
              ? "The mailboxes could not be read. Open Mail once, then come back."
              : "No connected mailboxes found. Connect Gmail on the Mail page."}
          </p>
        ) : (
          <>
            {connected.map((account) => (
              <SwitchRow
                key={account.id}
                label={accountLabel(account)}
                labelSuffix={
                  account.provider ? (
                    <ProviderPill provider={account.provider} />
                  ) : undefined
                }
                description={mailboxNote(account)}
                on={ticked(account)}
                onChange={(on) => toggle(account, on)}
              />
            ))}
            {missing.map((account) => (
              <SwitchRow
                key={account}
                label={account}
                description="Not connected to Mail right now. Untick it to take it off."
                on
                onChange={(on) => toggle(account, on)}
              />
            ))}
          </>
        )
      ) : null}
    </div>
  );
}
