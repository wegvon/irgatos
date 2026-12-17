import { RefreshCw } from "../../../shared/ui/icons";
import type { BloopStatus } from "../model/mail";

/** Shows Bloop.email CLI status and its connected mailboxes inside Mail
 *  connections. When Bloop has accounts, Irgatos reads every mailbox
 *  (Gmail, Outlook, iCloud, IMAP) through Bloop automatically. */
export function BloopStatusCard({
  bloop,
  checking,
  onRecheck,
}: {
  bloop?: BloopStatus;
  checking: boolean;
  onRecheck: () => void;
}) {
  const accounts = bloop?.accounts ?? [];
  const ready = accounts.length > 0;
  const installed = !!bloop?.path;

  return (
    <div className="flex flex-col gap-2 rounded-md border border-stroke p-3 text-[12px]">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="font-medium text-content">
            Bloop.email{ready ? " · Active" : ""}
          </p>
          <p className="mt-0.5 leading-relaxed text-content/55">
            Every Gmail, Outlook, iCloud and IMAP mailbox in Bloop.email syncs
            here automatically over its local CLI.
          </p>
        </div>
        <button
          type="button"
          onClick={onRecheck}
          disabled={checking}
          className="inline-flex shrink-0 items-center gap-1 rounded border border-stroke px-2 py-1 text-[11px] text-content/80 hover:bg-surface-hover disabled:opacity-50"
        >
          <RefreshCw
            className={`size-3 ${checking ? "animate-spin" : ""}`}
            strokeWidth={1.75}
          />
          Check again
        </button>
      </div>

      {ready ? (
        <div className="rounded bg-emerald-500/10 px-2.5 py-2">
          <p className="font-medium text-content">
            Connected mailboxes ({accounts.length})
          </p>
          <ul className="mt-1 space-y-0.5 text-content/75">
            {accounts.map((a) => (
              <li key={a.id}>{a.email}</li>
            ))}
          </ul>
          <p className="mt-1.5 text-[11px] text-content/55">
            Add or remove accounts in Bloop.email, then click Check again.
          </p>
        </div>
      ) : (
        <p className="rounded bg-amber-500/10 px-2.5 py-2 text-content">
          {!installed
            ? "Bloop.email CLI is not enabled on this Mac yet. Enable it in Bloop.email → Settings → Command Line."
            : bloop?.error && !/no connected email/i.test(bloop.error)
              ? `Bloop CLI is installed but could not list accounts: ${bloop.error}`
              : "Bloop CLI is installed; connect an email account in Bloop.email first."}
        </p>
      )}
    </div>
  );
}
