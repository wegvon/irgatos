import { lazySurface } from "../shared/ui/lazySurface";

// Optional surfaces App loads on demand, kept out of its startup graph.
export const SearchView = lazySurface(
  async () => {
    const module = await import("../features/search/ui/SearchView");
    return { default: module.SearchView };
  },
  { suspense: false },
);
export const SettingsView = lazySurface(
  async () => {
    const module = await import("../features/settings/ui/SettingsView");
    return { default: module.SettingsView };
  },
  { suspense: false },
);
export const InboxView = lazySurface(
  async () => {
    const module = await import("../features/inbox/ui/InboxView");
    return { default: module.InboxView };
  },
  { suspense: false },
);
export const LinkedWorkItemPanel = lazySurface(async () => {
  const module = await import("../features/inbox/ui/InboxView");
  return { default: module.LinkedWorkItemPanel };
});
export const BrowserPanel = lazySurface(async () => {
  const module = await import("../features/browser/ui/BrowserPanel");
  return { default: module.BrowserPanel };
});
export const NotesView = lazySurface(
  async () => {
    const module = await import("../features/notes/ui/NotesView");
    return { default: module.NotesView };
  },
  { suspense: false },
);
export const AutomationsView = lazySurface(
  async () => {
    const module = await import("../features/automations/ui/AutomationsView");
    return { default: module.AutomationsView };
  },
  { suspense: false },
);
export const KanbanView = lazySurface(
  async () => {
    const module = await import("../features/kanban/ui/KanbanView");
    return { default: module.KanbanView };
  },
  { suspense: false },
);
export const FleetView = lazySurface(
  async () => {
    const module = await import("../features/fleet/ui/FleetView");
    return { default: module.FleetView };
  },
  { suspense: false },
);
export const FeedView = lazySurface(
  async () => {
    const module = await import("../features/feed/ui/FeedView");
    return { default: module.FeedView };
  },
  { suspense: false },
);
export const MailView = lazySurface(
  async () => {
    const module = await import("../features/mail/ui/MailView");
    return { default: module.MailView };
  },
  { suspense: false },
);
export const RemindersView = lazySurface(
  async () => {
    const module = await import("../features/reminders/ui/RemindersView");
    return { default: module.RemindersView };
  },
  { suspense: false },
);
export const IdeasView = lazySurface(
  async () => {
    const module = await import("../features/ideas/ui/IdeasView");
    return { default: module.IdeasView };
  },
  { suspense: false },
);
export const FreeChatView = lazySurface(
  async () => {
    const module = await import("../features/freechat/ui/FreeChatView");
    return { default: module.FreeChatView };
  },
  { suspense: false },
);
