import { useState } from "react";
import {
  Key,
  LoaderCircle,
  Pencil,
  Plus,
  Trash2,
} from "../../../shared/ui/icons";
import {
  removeImapAccount,
  saveImapAccount,
  testImapAccount,
  type ImapAccountInput,
  type ImapAccountView,
  type ImapSecurity,
  type ImapTestResult,
  type MailSettings,
} from "../model/mail";

/** The ports each security setting usually listens on. */
const IMAP_PORTS: Record<ImapSecurity, string> = { tls: "993", starttls: "143" };
const SMTP_PORTS: Record<ImapSecurity, string> = { tls: "465", starttls: "587" };

const SECURITY_LABELS: Record<ImapSecurity, string> = {
  tls: "SSL/TLS",
  starttls: "STARTTLS",
};

const field =
  "mt-1 w-full min-w-0 rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none placeholder:text-content/30 focus:border-content/40";

const rowButton =
  "shrink-0 rounded px-1.5 py-0.5 text-[11.5px] text-content/60 hover:bg-content/5 hover:text-content disabled:opacity-40";

/** What the form holds while a mailbox is added or edited. */
type Draft = {
  /** The mailbox being edited; "" for a new one. */
  id: string;
  label: string;
  email: string;
  username: string;
  password: string;
  imapHost: string;
  imapPort: string;
  imapSecurity: ImapSecurity;
  smtpHost: string;
  smtpPort: string;
  smtpSecurity: ImapSecurity;
  smtpUsername: string;
  smtpPassword: string;
  /** The SMTP side signs in with a login of its own. */
  smtpLogin: boolean;
  /** A port the user typed stays as it is when the security changes. */
  imapPortEdited: boolean;
  smtpPortEdited: boolean;
  /** The account already has a password in the Keychain. */
  hasPassword: boolean;
};

const blankDraft = (): Draft => ({
  id: "",
  label: "",
  email: "",
  username: "",
  password: "",
  imapHost: "",
  imapPort: IMAP_PORTS.tls,
  imapSecurity: "tls",
  smtpHost: "",
  smtpPort: SMTP_PORTS.tls,
  smtpSecurity: "tls",
  smtpUsername: "",
  smtpPassword: "",
  smtpLogin: false,
  imapPortEdited: false,
  smtpPortEdited: false,
  hasPassword: false,
});

const draftOf = (account: ImapAccountView): Draft => ({
  id: account.id,
  label: account.label,
  email: account.email,
  username: account.username,
  password: "",
  imapHost: account.imapHost,
  imapPort: String(account.imapPort),
  imapSecurity: account.imapSecurity,
  smtpHost: account.smtpHost,
  smtpPort: String(account.smtpPort),
  smtpSecurity: account.smtpSecurity,
  smtpUsername: account.smtpUsername,
  smtpPassword: "",
  imapPortEdited: true,
  smtpPortEdited: true,
  // Rust fills a blank SMTP username with the IMAP one.
  smtpLogin: !!account.smtpUsername && account.smtpUsername !== account.username,
  hasPassword: account.hasPassword,
});

const text = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The port as a number, or the default when the field is empty or not one. */
const portOf = (value: string, fallback: string) => {
  const port = Number.parseInt(value.trim(), 10);
  return Number.isInteger(port) && port > 0 && port < 65536
    ? port
    : Number.parseInt(fallback, 10);
};

/** What the form still needs before it can reach the servers. */
function problemOf(draft: Draft): string | null {
  const email = draft.email.trim();
  if (!email) return "Enter the mail address, such as support@serverhop.net.";
  if (!email.includes("@")) return "The mail address needs an @.";
  if (!draft.imapHost.trim())
    return "Enter the IMAP server, such as mail.serverhop.net.";
  if (!draft.password && !draft.hasPassword)
    return "Enter the password for this mailbox.";
  return null;
}

/** What the page sends to Rust: a blank username is the address, a blank
 *  SMTP host the IMAP one, and a blank password keeps the Keychain one. */
function inputOf(draft: Draft): ImapAccountInput {
  const email = draft.email.trim();
  const imapHost = draft.imapHost.trim();
  const username = draft.username.trim() || email;
  return {
    ...(draft.id ? { id: draft.id } : {}),
    label: draft.label.trim(),
    email,
    username,
    imapHost,
    imapPort: portOf(draft.imapPort, IMAP_PORTS[draft.imapSecurity]),
    imapSecurity: draft.imapSecurity,
    smtpHost: draft.smtpHost.trim() || imapHost,
    smtpPort: portOf(draft.smtpPort, SMTP_PORTS[draft.smtpSecurity]),
    smtpSecurity: draft.smtpSecurity,
    smtpUsername: draft.smtpLogin ? draft.smtpUsername.trim() : "",
    ...(draft.password ? { password: draft.password } : {}),
    ...(draft.smtpLogin && draft.smtpPassword
      ? { smtpPassword: draft.smtpPassword }
      : {}),
  };
}

/** The test's own words, or the one line the form shows instead. */
function testLine(result: ImapTestResult): string {
  if (!result.ok) return result.message || "The mailbox could not be reached.";
  const folders = result.folders === 1 ? "folder" : "folders";
  return `IMAP connected (${result.folders} ${folders}), SMTP ready.`;
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="flex min-w-0 flex-col text-[11.5px] text-content/50">
      <span>{label}</span>
      {children}
      {hint ? (
        <span className="mt-0.5 text-[11px] leading-4 text-content/35">
          {hint}
        </span>
      ) : null}
    </label>
  );
}

/**
 * The IMAP/SMTP mailboxes Mail reads beside Gmail: any server the user owns,
 * signed in with a password that only ever reaches the macOS Keychain.
 */
export function ImapAccountsPanel({
  accounts,
  onSettingsChanged,
}: {
  /** The saved mailboxes, from the settings the Mail page already holds. */
  accounts: ImapAccountView[];
  /** What Mail shows after one is added, edited or forgotten. */
  onSettingsChanged: (settings: MailSettings) => void;
}) {
  const [form, setForm] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [test, setTest] = useState<ImapTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  /** The mailbox whose Remove is waiting for its second click. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const closeForm = () => {
    setForm(null);
    setBusy(null);
    setTest(null);
    setTestError(null);
    setFormError(null);
  };

  const openNew = () => {
    setForm(blankDraft());
    setTest(null);
    setTestError(null);
    setFormError(null);
    setConfirming(null);
  };

  const openEdit = (account: ImapAccountView) => {
    setForm(draftOf(account));
    setTest(null);
    setTestError(null);
    setFormError(null);
    setConfirming(null);
  };

  const change = (patch: Partial<Draft>) => {
    setForm((current) => (current ? { ...current, ...patch } : current));
    setTest(null);
    setTestError(null);
    setFormError(null);
  };

  /** Picking a security setting moves the port to its usual one, unless the
   *  user typed a port of their own. */
  const changeSecurity = (side: "imap" | "smtp", security: ImapSecurity) => {
    setForm((current) => {
      if (!current) return current;
      const ports = side === "imap" ? IMAP_PORTS : SMTP_PORTS;
      if (side === "imap")
        return {
          ...current,
          imapSecurity: security,
          imapPort: current.imapPortEdited ? current.imapPort : ports[security],
        };
      return {
        ...current,
        smtpSecurity: security,
        smtpPort: current.smtpPortEdited ? current.smtpPort : ports[security],
      };
    });
    setTest(null);
    setTestError(null);
    setFormError(null);
  };

  const runTest = async () => {
    if (!form) return;
    const found = problemOf(form);
    if (found) {
      setFormError(found);
      return;
    }
    setBusy("test");
    setFormError(null);
    setTest(null);
    setTestError(null);
    try {
      setTest(await testImapAccount(inputOf(form)));
    } catch (error: unknown) {
      setTestError(text(error));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    if (!form) return;
    const found = problemOf(form);
    if (found) {
      setFormError(found);
      return;
    }
    setBusy("save");
    setFormError(null);
    try {
      const saved = await saveImapAccount(inputOf(form));
      closeForm();
      onSettingsChanged(saved);
    } catch (error: unknown) {
      setFormError(text(error));
      setBusy(null);
    }
  };

  const remove = async (account: ImapAccountView) => {
    setRemoving(account.id);
    setListError(null);
    try {
      const saved = await removeImapAccount(account.id);
      setConfirming(null);
      onSettingsChanged(saved);
    } catch (error: unknown) {
      setListError(text(error));
    } finally {
      setRemoving(null);
    }
  };

  const nameOf = (account: ImapAccountView) =>
    account.label || account.email || account.id;

  return (
    <section
      className="flex flex-col gap-3 text-[12px]"
      aria-label="IMAP and SMTP mailboxes"
      data-imap-accounts
    >
      <div>
        <h3 className="text-[13px] font-semibold text-content">
          IMAP / SMTP mailboxes
        </h3>
        <p className="mt-1 leading-relaxed text-content/55">
          Any mailbox of your own: Irgatos reads it over IMAP and sends through
          SMTP. It works on its own or beside Gmail.
        </p>
      </div>

      {accounts.length ? (
        <ul className="flex flex-col divide-y divide-stroke rounded-md border border-stroke">
          {accounts.map((account) => {
            const confirmingThis = confirming === account.id;
            return (
              <li
                key={account.id}
                className="flex items-start gap-2 px-3 py-2"
                data-imap-account={account.id}
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[12.5px] text-content">
                    {account.label || account.email}
                  </p>
                  <p className="truncate text-[11.5px] text-content/50">
                    {account.email}
                  </p>
                  <p className="truncate text-[11px] text-content/40">
                    {`IMAP ${account.imapHost}:${account.imapPort}`}
                    {" · "}
                    {`SMTP ${account.smtpHost}:${account.smtpPort}`}
                  </p>
                  <p className="mt-0.5 flex items-center gap-1 text-[11px] text-content/40">
                    <Key className="size-3 shrink-0" strokeWidth={1.75} />
                    {account.hasPassword
                      ? "Password in Keychain"
                      : "No password saved yet"}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  {confirmingThis ? (
                    <>
                      <button
                        type="button"
                        disabled={removing === account.id}
                        aria-label={`Confirm removing ${nameOf(account)}`}
                        onClick={() => void remove(account)}
                        className="shrink-0 rounded px-1.5 py-0.5 text-[11.5px] text-red-400 hover:bg-red-400/10 disabled:opacity-40"
                      >
                        {removing === account.id ? "Removing…" : "Remove"}
                      </button>
                      <button
                        type="button"
                        disabled={removing === account.id}
                        aria-label={`Keep ${nameOf(account)}`}
                        onClick={() => setConfirming(null)}
                        className={rowButton}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        aria-label={`Edit ${nameOf(account)}`}
                        onClick={() => openEdit(account)}
                        className={rowButton}
                      >
                        <Pencil className="size-3" strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        aria-label={`Remove ${nameOf(account)}`}
                        onClick={() => {
                          setConfirming(account.id);
                          setListError(null);
                        }}
                        className={rowButton}
                      >
                        <Trash2 className="size-3" strokeWidth={1.75} />
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-content/45">
          No IMAP / SMTP mailbox yet. Add one below to read it here.
        </p>
      )}

      {listError ? (
        <p role="alert" className="text-red-400">
          {listError}
        </p>
      ) : null}

      {form === null ? (
        <button
          type="button"
          onClick={openNew}
          className="flex w-fit items-center gap-1 rounded-md border border-stroke px-2.5 py-1 text-[12px] text-content/80 hover:bg-content/5 hover:text-content"
        >
          <Plus className="size-3.5" strokeWidth={1.75} />
          Add IMAP / SMTP mailbox
        </button>
      ) : (
        <form
          className="flex flex-col gap-2 rounded-md border border-stroke px-3 py-2.5"
          data-imap-form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <p className="text-[12px] font-medium text-content">
            {form.id ? "Edit mailbox" : "New mailbox"}
          </p>

          <div className="grid grid-cols-2 gap-2">
            <Field label="Label" hint="Optional, such as Server Hop Support">
              <input
                aria-label="Label"
                className={field}
                value={form.label}
                spellCheck={false}
                autoComplete="off"
                placeholder="Server Hop Support"
                onChange={(event) => change({ label: event.target.value })}
              />
            </Field>
            <Field label="Email address">
              <input
                aria-label="Email address"
                className={field}
                value={form.email}
                spellCheck={false}
                autoComplete="off"
                placeholder="support@serverhop.net"
                onChange={(event) => change({ email: event.target.value })}
              />
            </Field>
            <Field label="Username" hint="Optional, defaults to the address">
              <input
                aria-label="Username"
                className={field}
                value={form.username}
                spellCheck={false}
                autoComplete="off"
                placeholder={form.email || "support@serverhop.net"}
                onChange={(event) => change({ username: event.target.value })}
              />
            </Field>
            <Field label="Password">
              <input
                aria-label="Password"
                type="password"
                className={field}
                value={form.password}
                autoComplete="off"
                placeholder={
                  form.hasPassword
                    ? "Leave blank to keep saved Keychain password"
                    : "Mailbox password"
                }
                onChange={(event) => change({ password: event.target.value })}
              />
            </Field>
          </div>

          <p className="flex items-center gap-1 text-[11px] leading-4 text-content/40">
            <Key className="size-3 shrink-0" strokeWidth={1.75} />
            Passwords are stored only in your macOS Keychain — never in files or
            agent prompts.
          </p>

          <div className="grid grid-cols-[1fr_4.5rem_7rem] gap-2">
            <Field label="IMAP server">
              <input
                aria-label="IMAP host"
                className={field}
                value={form.imapHost}
                spellCheck={false}
                autoComplete="off"
                placeholder="mail.serverhop.net"
                onChange={(event) => change({ imapHost: event.target.value })}
              />
            </Field>
            <Field label="Port">
              <input
                aria-label="IMAP port"
                className={field}
                inputMode="numeric"
                value={form.imapPort}
                onChange={(event) =>
                  change({
                    imapPort: event.target.value,
                    imapPortEdited: true,
                  })
                }
              />
            </Field>
            <Field label="Security">
              <select
                aria-label="IMAP security"
                className={field}
                value={form.imapSecurity}
                onChange={(event) =>
                  changeSecurity(
                    "imap",
                    event.target.value as ImapSecurity,
                  )
                }
              >
                {(["tls", "starttls"] as const).map((security) => (
                  <option key={security} value={security}>
                    {SECURITY_LABELS[security]}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <div className="grid grid-cols-[1fr_4.5rem_7rem] gap-2">
            <Field label="SMTP server" hint="Blank uses the IMAP server">
              <input
                aria-label="SMTP host"
                className={field}
                value={form.smtpHost}
                spellCheck={false}
                autoComplete="off"
                placeholder={form.imapHost || "mail.serverhop.net"}
                onChange={(event) => change({ smtpHost: event.target.value })}
              />
            </Field>
            <Field label="Port">
              <input
                aria-label="SMTP port"
                className={field}
                inputMode="numeric"
                value={form.smtpPort}
                onChange={(event) =>
                  change({
                    smtpPort: event.target.value,
                    smtpPortEdited: true,
                  })
                }
              />
            </Field>
            <Field label="Security">
              <select
                aria-label="SMTP security"
                className={field}
                value={form.smtpSecurity}
                onChange={(event) =>
                  changeSecurity(
                    "smtp",
                    event.target.value as ImapSecurity,
                  )
                }
              >
                {(["tls", "starttls"] as const).map((security) => (
                  <option key={security} value={security}>
                    {SECURITY_LABELS[security]}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <button
            type="button"
            aria-expanded={form.smtpLogin}
            onClick={() => change({ smtpLogin: !form.smtpLogin })}
            className="w-fit text-[11.5px] text-content/50 hover:text-content"
          >
            {form.smtpLogin ? "- Different SMTP login" : "+ Different SMTP login"}
          </button>
          {form.smtpLogin ? (
            <div className="grid grid-cols-2 gap-2">
              <Field label="SMTP username" hint="Blank uses the IMAP username">
                <input
                  aria-label="SMTP username"
                  className={field}
                  value={form.smtpUsername}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={form.username || form.email}
                  onChange={(event) =>
                    change({ smtpUsername: event.target.value })
                  }
                />
              </Field>
              <Field label="SMTP password" hint="Blank uses the IMAP password">
                <input
                  aria-label="SMTP password"
                  type="password"
                  className={field}
                  value={form.smtpPassword}
                  autoComplete="off"
                  placeholder="Mailbox password"
                  onChange={(event) =>
                    change({ smtpPassword: event.target.value })
                  }
                />
              </Field>
            </div>
          ) : null}

          {formError ? (
            <p role="alert" className="text-red-400">
              {formError}
            </p>
          ) : null}
          {test ? (
            <p
              role="status"
              data-imap-test-result={test.ok ? "ok" : "error"}
              className={test.ok ? "text-emerald-500" : "text-red-400"}
            >
              {testLine(test)}
            </p>
          ) : null}
          {testError ? (
            <p role="alert" className="text-red-400">
              {testError}
            </p>
          ) : null}

          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={busy !== null}
              className="rounded-md bg-content px-3 py-1.5 text-[12px] font-medium text-background-base disabled:opacity-40"
            >
              {busy === "save" ? "Saving…" : "Save mailbox"}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void runTest()}
              className="flex items-center gap-1 rounded-md px-2.5 py-1.5 text-[12px] text-content/70 hover:bg-content/5 hover:text-content disabled:opacity-40"
            >
              {busy === "test" ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : null}
              Test connection
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={closeForm}
              className="rounded-md px-2.5 py-1.5 text-[12px] text-content/60 hover:bg-content/5 hover:text-content disabled:opacity-40"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
