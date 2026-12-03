/**
 * Plan limits as the iPhone app's Usage screen shows them: one provider per agent,
 * its first account as the provider's own windows and any others as login profiles.
 */
import type { WebUsage, WebUsageAccount } from "../../web-access/model/protocol";

export type UsageWindow = {
  id: string;
  label: string;
  percent: number;
  resetsAt?: number;
  text?: string;
};

export type UsageProvider = {
  id: string;
  name: string;
  windows: UsageWindow[];
  source: string;
  updatedAt: number;
  defaultLoginProfile?: string;
  loginProfiles: { id: string; name: string; windows: UsageWindow[]; updatedAt: number }[];
};

export type Usage = { providers: UsageProvider[]; services: { id: string; name: string; shown: boolean }[] };

function windows(account: WebUsageAccount): UsageWindow[] {
  const shown = account.windows.map((w) => ({
    id: w.title,
    label: w.title,
    percent: Math.max(0, Math.min(100, w.usedPercent)),
    ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
  }));
  if (account.extra !== undefined)
    shown.push({ id: "extra", label: "Extra usage", percent: 0, text: `$${account.extra.toFixed(2)}` } as UsageWindow);
  if (!shown.length && account.status)
    shown.push({ id: "status", label: account.status, percent: 0, text: account.detail ?? account.status } as UsageWindow);
  return shown;
}

export function usageOf(web: WebUsage): Usage {
  const byProvider = new Map<string, WebUsageAccount[]>();
  for (const account of web.accounts) {
    const list = byProvider.get(account.provider) ?? [];
    list.push(account);
    byProvider.set(account.provider, list);
  }
  const providers = [...byProvider.entries()].map(([id, [first, ...others]]) => ({
    id,
    name: first.title,
    windows: windows(first),
    source: "irgatos",
    updatedAt: web.at,
    ...(others.length && first.account ? { defaultLoginProfile: first.account } : {}),
    loginProfiles: others.map((account, index) => ({
      id: `${id}-${index + 1}`,
      name: account.account ?? `${first.title} ${index + 2}`,
      windows: windows(account),
      updatedAt: web.at,
    })),
  }));
  return { providers, services: providers.map((p) => ({ id: p.id, name: p.name, shown: true })) };
}
