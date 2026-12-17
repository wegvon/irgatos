import type {
  MailAccount,
  MailPage,
  MailSettings,
  MailThread,
} from "../../src/features/mail/model/mail";
import type { IdeasState } from "../../src/features/ideas/model/ideas";
import type { FeedItem, FeedOverview } from "../../src/features/feed/model/feed";

// Sample answers for the app preview, so Mail, Ideas and Feed show content
// instead of empty states.
const now = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;

const mailSettings: MailSettings = {
  endpoint: "",
  hasKey: false,
  backend: "gog",
  gog: {
    path: "/opt/homebrew/bin/gog",
    accounts: [
      { id: "me@example.com", email: "me@example.com" },
      { id: "me@work.example", email: "me@work.example" },
    ],
  },
};
const mailAccounts: MailAccount[] = [
  { id: "me@example.com", email: "me@example.com" },
  { id: "me@work.example", email: "me@work.example" },
];

const rows = [
  ["Ayşe Demir", "Toplantı notları ve sonraki adımlar", "Dünkü görüşmenin notlarını ekledim, perşembeye kadar dönersen sevinirim.", 12 * MIN, true, 3],
  ["GitHub", "[irgatos] Release 0.5.4 is ready", "The draft release is waiting for your review.", 48 * MIN, true, 1],
  ["Mert Kaya", "Re: Fatura", "Merhaba, faturayı ilettim. Bir sorun olursa haber ver.", 3 * HOUR, false, 2],
  ["Linear", "Weekly digest", "12 issues closed, 4 opened this week across your projects.", 7 * HOUR, false, 1],
  ["Elif Şahin", "Hafta sonu planı", "Cumartesi kahvaltıya ne dersin? Saat on gibi.", 26 * HOUR, false, 4],
] as const;

const mailList: MailPage = {
  threads: rows.map(([from, subject, snippet, ago, unread, count], i) => ({
    id: `thread-${i}`,
    account: i % 2 ? "me@work.example" : "me@example.com",
    subject,
    from,
    snippet,
    date: now - ago,
    unread,
    inInbox: true,
    messageCount: count,
  })),
  nextPageTokens: {},
  errors: [],
};

const mailThread: MailThread = {
  id: "thread-0",
  subject: "Toplantı notları ve sonraki adımlar",
  unread: true,
  inInbox: true,
  me: "me@example.com",
  drafts: [],
  messages: [
    {
      id: "m1",
      from: "Ayşe Demir <ayse@example.com>",
      to: "me@example.com",
      cc: "",
      date: now - 5 * HOUR,
      subject: "Toplantı notları ve sonraki adımlar",
      body: "Merhaba,\n\nDünkü görüşmenin notlarını ekledim. Öne çıkanlar:\n\n- Yeni tasarım perşembe sunulacak\n- Bütçe onayı bekleniyor\n\nSevgiler,\nAyşe",
      unread: false,
      attachments: ["notlar.pdf"],
      hidden: [],
    },
    {
      id: "m2",
      from: "Me <me@example.com>",
      to: "ayse@example.com",
      cc: "",
      date: now - 2 * HOUR,
      subject: "Re: Toplantı notları ve sonraki adımlar",
      body: "Teşekkürler Ayşe, perşembe uygun. Sunumdan önce taslağa bakarım.",
      quoted: "On Mon, Ayşe Demir wrote:\n> Dünkü görüşmenin notlarını ekledim.",
      unread: false,
      attachments: [],
      hidden: [],
    },
    {
      id: "m3",
      from: "Ayşe Demir <ayse@example.com>",
      to: "me@example.com",
      cc: "",
      date: now - 12 * MIN,
      subject: "Re: Toplantı notları ve sonraki adımlar",
      body: "Harika, perşembeye kadar dönersen sevinirim.",
      unread: true,
      attachments: [],
      hidden: [],
    },
  ],
};

const card = (
  id: string,
  listId: string,
  title: string,
  labelIds: string[] = [],
  tasks = 0,
) => ({
  id,
  listId,
  title,
  description: "",
  labelIds,
  project: null,
  tasks: Array.from({ length: tasks }, (_, i) => ({
    id: `${id}-t${i}`,
    text: `Adım ${i + 1}`,
    done: i === 0,
  })),
  dueAt: null,
  createdAt: now - 3 * 24 * HOUR,
  updatedAt: now - HOUR,
});

const ideas: IdeasState = {
  boards: [
    {
      id: "b1",
      title: "Fikirler",
      createdAt: now - 30 * 24 * HOUR,
      labels: [
        { id: "l1", name: "Uygulama", color: "blue" },
        { id: "l2", name: "Kişisel", color: "green" },
        { id: "l3", name: "Acil", color: "red" },
        { id: "l4", name: "Belki", color: "purple" },
      ],
      lists: [
        { id: "inbox", title: "Inbox", cards: [card("c1", "inbox", "Açık tema için yumuşak palet", ["l1"]), card("c2", "inbox", "Haftalık okuma listesi", ["l2"])] },
        { id: "exploring", title: "Exploring", cards: [card("c3", "exploring", "Sesli not → fikir kartı", ["l1", "l4"], 3)] },
        { id: "next", title: "Next up", cards: [card("c4", "next", "Mail özetini sabah bildirimi yap", ["l1", "l3"], 2)] },
        { id: "parked", title: "Parked", cards: [card("c5", "parked", "iPad için ayrı yerleşim", [])] },
      ],
    },
  ],
};

const feedOverview: FeedOverview = {
  interests: [
    { id: "i1", title: "Rust ve Tauri", description: "", enabled: true, createdAt: now, updatedAt: now, embedded: true },
    { id: "i2", title: "Yerel LLM", description: "", enabled: true, createdAt: now, updatedAt: now, embedded: true },
  ],
  threshold: 0.4,
  scoring: true,
  counts: { unread: 3, filtered: 5, saved: 1, unscored: 0 },
  lastCollected: { x: now - 40 * MIN },
  collector: null,
};

const post = (i: number, author: string, text: string, score: number): FeedItem => ({
  id: `p${i}`,
  source: "x",
  externalId: `${i}`,
  url: "https://example.com",
  author,
  authorName: author,
  text,
  summary: "",
  publishedAt: now - i * HOUR,
  collectedAt: now - i * HOUR,
  metrics: { likes: 120 * i, reposts: 14 * i },
  media: [],
  agentInterest: "",
  interestId: "i1",
  score,
  read: i > 2,
  saved: i === 1,
  similar: i === 2 ? 2 : 0,
});

const feedItems = {
  items: [
    post(1, "tauri_apps", "Tauri 2.6 is out: faster IPC, smaller bundles and a new window effects API on macOS.", 0.82),
    post(2, "rustlang", "Rust 1.95 stabilises async closures in traits. Here is what changes for library authors.", 0.71),
    post(3, "localai", "Running a 7B model at 60 tok/s on an M3 with the new Metal kernels.", 0.55),
  ],
  total: 3,
};

const startOfToday = new Date(now).setHours(0, 0, 0, 0);
const reminderLists = [
  { id: "l1", title: "Irgatos", color: "#f2994a", count: 3, isDefault: false },
  { id: "l2", title: "Home", color: "#56ccf2", count: 1, isDefault: true },
];
const reminder = (
  id: string,
  title: string,
  list: (typeof reminderLists)[number],
  dueAt: number | null,
  extra: Record<string, unknown> = {},
) => ({
  id,
  externalId: null,
  title,
  notes: null,
  listId: list.id,
  listName: list.title,
  listColor: list.color,
  dueAt,
  allDay: false,
  priority: "none",
  completed: false,
  completedAt: null,
  url: null,
  createdAt: now - HOUR,
  updatedAt: now - HOUR,
  link: null,
  ...extra,
});
const noLink = { sessionId: null, cardId: null, irgatId: null, taskId: null };
const appleReminders = [
  reminder("r1", "Renew the car insurance", reminderLists[1], startOfToday - 24 * HOUR, {
    allDay: true,
    priority: "high",
  }),
  reminder("r2", "Pick up the parcel", reminderLists[0], startOfToday, {
    allDay: true,
    notes: "Before the post office closes",
    link: { ...noLink, kind: "inbox", cardId: "c1" },
  }),
  reminder("r3", "Continue: checkout redesign", reminderLists[0], startOfToday + 20 * HOUR, {
    url: "irgatos://session/s1",
    notes: "Irgatos chat reminder · mobile-app",
    link: { ...noLink, kind: "session", sessionId: "s1" },
  }),
  reminder("r4", "Approve the Stripe payout change", reminderLists[0], null, {
    link: { ...noLink, kind: "attention", irgatId: "ops" },
  }),
];

// Board and Notes, so their Abotix look has cards to show.
const kcard = (id: string, columnId: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, columnId, title, notes: "", labels: [], createdAt: now - 2 * HOUR, updatedAt: now - HOUR, ...extra,
});
const kanbanBoard = {
  id: "kb1",
  project: "/Users/demo/mobile-app",
  createdAt: now - 30 * 24 * HOUR,
  columns: [
    { id: "todo", title: "To do", createdAt: now, updatedAt: now, cards: [
      kcard("k1", "todo", "Abotix açık tema kontrastı", { priority: "high", dueAt: now + 24 * HOUR }),
      kcard("k2", "todo", "Mail okunmamış çubuğu", { checklist: [{ id: "a", text: "Çubuk", done: true }, { id: "b", text: "Test", done: false }] }),
    ] },
    { id: "doing", title: "In progress", createdAt: now, updatedAt: now, cards: [
      kcard("k3", "doing", "Kanban kart gölgeleri", { priority: "urgent" }),
    ] },
    { id: "review", title: "Review", createdAt: now, updatedAt: now, cards: [
      kcard("k4", "review", "Notes iki panel düzeni"),
    ] },
    { id: "done", title: "Done", createdAt: now, updatedAt: now, cards: [
      kcard("k5", "done", "Geist tipografi"),
    ] },
  ],
};
const notes = [
  ["n1", "Abotix tasarım notları", "# Abotix\n\nAçık zemin, beyaz kartlar, tek mavi vurgu.", ["tasarım"]],
  ["n2", "Haftalık plan", "- Mail\n- Board\n- Notes", ["plan"]],
  ["n3", "Toplantı özeti", "Sonraki adımlar ve sorumlular.", []],
].map(([id, title, body, tags], i) => ({
  id, slug: id, title, body, tags, slugPending: false, createdAt: now - (i + 1) * HOUR, updatedAt: now - i * HOUR,
}));

// Inbox: a few GitHub work items for the demo project.
const workItems = [
  ["issue", 42, "Mail okunmamış çubuğu kayboluyor", 20 * MIN],
  ["pr", 41, "fix(abotix): raised panels on the canvas", 3 * HOUR],
  ["issue", 37, "Board sütun zemini koyu temada", 26 * HOUR],
].map(([kind, number, title, ago]) => ({
  kind, number, title, url: `https://github.com/demo/mobile-app/issues/${number}`, state: "open",
  updatedAt: new Date(now - Number(ago)).toISOString(), labels: [], assignees: [], draft: false,
  repo: "demo/mobile-app",
}));

export const PREVIEW_DATA: Record<string, unknown> = {
  code_graph_settings: { enabled: true, autoRefreshMinutes: 30 },
  code_graph_env_status: {
    uvPath: "/opt/homebrew/bin/uv",
    graphifyPath: "/Users/demo/.local/bin/graphify",
    mcpPath: "/Users/demo/.local/bin/graphify-mcp",
    installed: true,
    installing: false,
  },
  apple_reminders_status: {
    status: "full_access",
    message: "Connected to Apple Reminders.",
    settings: {
      enabled: true,
      inboxListName: "Irgatos",
      inboxEnabled: true,
      inboxTarget: "kanban",
      mirrorSessionReminders: true,
      mirrorAttentionItems: true,
      mirrorListName: "Irgatos",
    },
    lastSyncAt: now - 2 * MIN,
    lastSyncError: null,
  },
  apple_reminders_lists: reminderLists,
  apple_reminders_list: appleReminders,
  mail_settings: mailSettings,
  mail_accounts: mailAccounts,
  mail_list: mailList,
  mail_thread: mailThread,
  mail_thread_sessions: [],
  ideas_load: ideas,
  kanban_board: kanbanBoard,
  notes_list: notes,
  git_github_repo: "demo/mobile-app",
  git_github_repositories: ["demo/mobile-app"],
  git_github_work_items: workItems,
  git_github_work_item: workItems[0],
  git_github_work_item_details: { body: "Okunmamış satırın mavi çubuğu açık temada görünmüyor.", author: "ayse" },
  git_github_work_item_thread: {
    comments: [], commits: [], truncated: false, reviewDecision: "", baseRefName: "", headRefName: "",
  },
  notes_get: notes[0],
  feed_overview: feedOverview,
  feed_items: feedItems,
  feed_unread_count: 3,
  feed_sources_list: [
    { id: "s1", kind: "hn", name: "Hacker News", url: "https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30", enabled: true, lastFetchedAt: now - 12 * MIN, lastError: null, createdAt: now },
    { id: "s2", kind: "rss", name: "Rust Blog", url: "https://blog.rust-lang.org/feed.xml", enabled: true, lastFetchedAt: null, lastError: "The source request failed (404)", createdAt: now },
  ],
};
