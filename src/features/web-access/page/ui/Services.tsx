import { useEffect, useState } from "react";
import { LookRow } from "../vigil/LookRow";
import type { WebServices } from "../../model/protocol";
import { read } from "../client";
import { openSheet } from "../route";
import {
  Group,
  IconBadge,
  Pill,
  Spinner,
  TONE,
  plainButton,
  secondaryButton,
  useToast,
  type Tone,
} from "./parts";
import { Bell, BellOff, Monitor, RefreshCw } from "../../../../shared/ui/icons";
import { disablePush, enablePush, pushState, type PushState } from "../push";

type Service = WebServices["services"][number];

const STATE_TONE: Record<Service["state"], Tone> = {
  online: "emerald",
  slow: "amber",
  offline: "rose",
};

const STATE_LABEL: Record<Service["state"], string> = {
  online: "Online",
  slow: "Slow",
  offline: "Offline",
};

/** The Mac's icon with a dot in its worst service color. */
export function MacIcon({
  tone,
  small = false,
}: {
  tone: Tone;
  small?: boolean;
}) {
  return (
    <span className="relative">
      <Monitor className={small ? "size-5" : "size-[22px]"} />
      <span
        className={`${TONE[tone]} tone-dot absolute -right-0.5 -top-0.5 rounded-full ring-2 ring-(--color-background-base) ${small ? "size-2" : "size-2.5"}`}
      />
    </span>
  );
}

/** The worst state at a glance. */
export function macTone(
  services: Service[] | undefined,
  connected: boolean,
): Tone {
  if (!connected || services?.some((service) => service.state === "offline"))
    return "rose";
  if (services?.some((service) => service.state === "slow")) return "amber";
  return "emerald";
}

/** The worst state in words: "All good", "1 offline", "Mac offline". */
export function macSummary(
  services: Service[] | undefined,
  connected: boolean,
) {
  if (!connected) return "Mac offline";
  if (!services) return "Services";
  const offline = services.filter((service) => service.state === "offline");
  const slow = services.filter((service) => service.state === "slow");
  if (offline.length) return `${offline.length} offline`;
  if (slow.length) return `${slow.length} slow`;
  return "All good";
}

/** Header pill on the iPad: the worst service state; tap for the list. */
export function ServicesChip({
  services,
  connected,
}: {
  services: Service[] | undefined;
  connected: boolean;
}) {
  return (
    <button
      onClick={() => openSheet({ name: "services" })}
      className="web-press inline-flex h-10 items-center gap-2 rounded-full bg-content/8 px-3.5 text-[13.5px] font-semibold text-(--ink)"
    >
      <span
        className={`${TONE[macTone(services, connected)]} tone-dot size-2 rounded-full`}
      />
      {macSummary(services, connected)}
    </button>
  );
}

export function ServicesSheet({
  services,
  connected,
  onChecked,
}: {
  services: Service[] | undefined;
  connected: boolean;
  onChecked: (services: Service[]) => void;
}) {
  const [checking, setChecking] = useState(false);
  const checkNow = async () => {
    setChecking(true);
    try {
      onChecked((await read<WebServices>("services", { fresh: "1" })).services);
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="flex flex-col gap-4 px-5 pb-6">
      <div className="glass flex items-center gap-3.5 rounded-[24px] p-4">
        <IconBadge tone={connected ? "muted" : "rose"} size="size-11">
          <Monitor className="size-5" />
        </IconBadge>
        <div className="min-w-0 flex-1">
          <div className="text-[16px] font-semibold text-(--ink)">Your Mac</div>
          <div className="text-[13px] text-(--ink-2)">
            {connected
              ? "Connected over Tailscale"
              : "Not answering. Is Irgatos open and the Mac awake?"}
          </div>
        </div>
        <Pill tone={connected ? "emerald" : "rose"}>
          {connected ? "Live" : "Offline"}
        </Pill>
      </div>
      <PushRow />
      <LookRow />
      <Group>
        {services?.length ? (
          services.map((service) => (
            <div
              key={service.id}
              className="flex items-center gap-3 px-4 py-3.5"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[15px] font-semibold text-(--ink)">
                  {service.label}
                </div>
                <div className="truncate font-mono text-[12px] text-(--ink-3)">
                  {service.host}
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <Pill tone={STATE_TONE[service.state]}>
                  {STATE_LABEL[service.state]}
                </Pill>
                <span className="text-[12px] font-medium tabular-nums text-(--ink-3)">
                  {service.state === "offline"
                    ? (service.detail ?? "")
                    : service.latencyMs != null
                      ? `${service.latencyMs} ms`
                      : ""}
                </span>
              </div>
            </div>
          ))
        ) : (
          <div className="px-4 py-4 text-[15px] text-(--ink-2)">
            {services ? "No services in use." : "Checking…"}
          </div>
        )}
      </Group>
      <button
        className={`${secondaryButton} self-center`}
        disabled={checking || !connected}
        onClick={() => void checkNow()}
      >
        {checking ? <Spinner /> : <RefreshCw className="size-4" />}
        Check now
      </button>
    </div>
  );
}

const PUSH_DETAIL: Record<PushState, string> = {
  on: "This device gets a banner when a chat finishes or waits for you.",
  off: "Get a banner on this device when a chat finishes or waits for you.",
  denied: "Blocked in this device's Settings, under Notifications.",
  install:
    "Add this page to your Home Screen, open it from there, then turn notifications on here.",
  insecure:
    "Open this page at your Mac's https:// Tailscale address to get notifications.",
  unsupported: "This browser can't receive notifications.",
};

/** Turns Web Push on or off for this phone or tablet. */
function PushRow() {
  const toast = useToast();
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void pushState()
      .then(setState)
      .catch(() => setState("unsupported"));
  }, []);
  const toggle = (on: boolean) => {
    setBusy(true);
    // Called straight from the tap: iOS only prompts inside a user gesture.
    (on ? enablePush() : disablePush())
      .then((next) => {
        setState(next);
        if (next === "on") toast("Notifications on");
      })
      .catch((error: unknown) =>
        toast(error instanceof Error ? error.message : String(error), "error"),
      )
      .finally(() => setBusy(false));
  };
  if (!state) return null;
  const on = state === "on";
  return (
    <Group>
      <div className="flex items-center gap-3 px-4 py-3.5">
        <IconBadge tone={on ? "emerald" : "muted"} size="size-9">
          {on ? <Bell className="size-4" /> : <BellOff className="size-4" />}
        </IconBadge>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold text-(--ink)">
            Notifications
          </div>
          <div className="text-[13px] text-(--ink-2)">{PUSH_DETAIL[state]}</div>
        </div>
        {state === "on" || state === "off" ? (
          <button
            className={plainButton}
            disabled={busy}
            onClick={() => toggle(!on)}
          >
            {busy ? <Spinner /> : on ? "Turn off" : "Turn on"}
          </button>
        ) : null}
      </div>
    </Group>
  );
}
