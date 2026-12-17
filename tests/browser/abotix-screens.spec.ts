import { expect, test, type Page } from "@playwright/test";

// The Abotix look must win over Tailwind in the rendered app: these read
// computed styles, so a selector that stops matching fails here.
test.use({ viewport: { width: 1440, height: 900 } });

const WHITE = "rgb(255, 255, 255)";
const CANVAS = "rgb(245, 246, 248)";
const DARK_CANVAS = "rgb(15, 16, 20)";
const DARK_RAISED = "rgb(24, 25, 31)";

async function open(page: Page, screen: string, query = "") {
  await page.goto(`/tests/browser/app-preview.html?project=1&ui=abotix${query}`);
  await page.locator("button", { hasText: new RegExp(`^${screen}`) }).first().click();
}

const bg = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => getComputedStyle(el).backgroundColor);

const radius = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => getComputedStyle(el).borderTopLeftRadius);

test("Mail: raised list on the canvas, blue unread bar and selected row", async ({ page }) => {
  await open(page, "Mail", "&scheme=light");
  await page.locator("[data-abx-thread]").first().click();
  await expect.poll(() => bg(page, ":has(> [data-abx-mail-list])")).toBe(CANVAS);
  expect(await bg(page, "[data-abx-mail-list]")).toBe(WHITE);
  expect(await radius(page, "[data-abx-mail-list]")).toBe("10px");
  expect(await bg(page, "[data-abx-message]")).toBe(WHITE);
  // Polled: the row eases its background in over 120ms.
  await expect
    .poll(() => bg(page, '[data-abx-thread][aria-current="true"]'))
    .toBe("rgb(234, 241, 254)");
  const bar = await page
    .locator("[data-abx-thread][data-unread]:not([aria-current])")
    .first()
    .evaluate((el) => getComputedStyle(el, "::before").backgroundColor);
  expect(bar).toBe("rgb(37, 99, 235)");
});

test("Mail in dark: dark canvas and raised panels", async ({ page }) => {
  await open(page, "Mail", "&scheme=dark");
  await expect.poll(() => bg(page, ":has(> [data-abx-mail-list])")).toBe(DARK_CANVAS);
  expect(await bg(page, "[data-abx-mail-list]")).toBe(DARK_RAISED);
});

test("Feed: raised side panel and posts", async ({ page }) => {
  await open(page, "Feed", "&scheme=light");
  await expect.poll(() => bg(page, "[data-abx-post]")).toBe(WHITE);
  expect(await bg(page, "[data-abx-feed-side]")).toBe(WHITE);
  expect(await bg(page, ":has(> [data-abx-feed-side])")).toBe(CANVAS);
});

test("Board: canvas, tinted columns, white cards", async ({ page }) => {
  await open(page, "Board", "&scheme=light");
  await expect.poll(() => bg(page, "[data-kanban-card]")).toBe(WHITE);
  expect(await bg(page, "[data-kanban-all]")).toBe(CANVAS);
  expect(await bg(page, "[data-kanban-all-column]")).toBe("rgb(236, 238, 242)");
  expect(await radius(page, "[data-kanban-card]")).toBe("10px");
});

test("Notes: canvas and raised panes, also under the error banner", async ({ page }) => {
  await open(page, "Notes", "&scheme=light");
  const body = "[data-app-notes] :has(> [data-abx-notes-list])";
  await expect.poll(() => bg(page, body)).toBe(CANVAS);
  expect(await bg(page, "[data-abx-notes-list]")).toBe(WHITE);
  expect(await bg(page, "[data-abx-notes-list] + div")).toBe(WHITE);

  await open(page, "Notes", "&scheme=light&notesError=1");
  await expect(page.locator('[data-app-notes] [role="alert"]')).toBeVisible();
  await expect.poll(() => bg(page, body)).toBe(CANVAS);
  const alertPadding = await page
    .locator('[data-app-notes] [role="alert"]')
    .evaluate((el) => getComputedStyle(el).paddingTop);
  expect(alertPadding).toBe("6px"); // its own py-1.5, not the panel gutter
});

test("Inbox: raised list and detail, blue unseen bar", async ({ page }) => {
  await open(page, "Inbox", "&scheme=light");
  await expect(page.locator("[data-abx-item][data-unseen]").first()).toBeVisible();
  expect(await bg(page, ":has(> [data-abx-inbox-list])")).toBe(CANVAS);
  expect(await bg(page, "[data-abx-inbox-list]")).toBe(WHITE);
  expect(await bg(page, "[data-abx-inbox-list] + div")).toBe(WHITE);
  const bar = await page
    .locator("[data-abx-item][data-unseen]")
    .last()
    .evaluate((el) => getComputedStyle(el, "::before").backgroundColor);
  expect(bar).toBe("rgb(37, 99, 235)");
});

test("Fleet: canvas with raised session cards", async ({ page }) => {
  await page.goto("/tests/browser/fleet.html");
  await page.evaluate(() => document.documentElement.classList.add("ui-abotix", "theme-light"));
  await expect(page.locator("article[data-fleet-session]").first()).toBeVisible();
  expect(await bg(page, "[data-app-fleet]")).toBe(CANVAS);
  // Polled: the look is switched on after load and the card eases its colour.
  await expect.poll(() => bg(page, "article[data-fleet-session]")).toBe(WHITE);
  expect(await radius(page, "article[data-fleet-session]")).toBe("10px");
});
