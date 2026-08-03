import { chromium } from "playwright";

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  page.on("console", (msg) => {
    console.log(`[BROWSER LOG ${msg.type()}]:`, msg.text());
  });

  page.on("pageerror", (err) => {
    console.error(`[BROWSER UNCAUGHT ERROR]:`, err.stack || err.message);
  });

  console.log("Navigating to http://localhost:3005...");
  await page.goto("http://localhost:3005", { waitUntil: "networkidle" });

  // Check if onboarding modal is open and close it
  const closeBtn = page.locator("button[aria-label='Close']");
  if (await closeBtn.isVisible().catch(() => false)) {
    console.log("Closing onboarding modal...");
    await closeBtn.click();
    await page.waitForTimeout(500);
  }

  console.log("Clicking on Board/Kanban...");
  const boardNav = page.locator("text=Board").first();
  if (await boardNav.isVisible().catch(() => false)) {
    await boardNav.click();
    await page.waitForTimeout(1000);
  }

  console.log("Finding goal cards...");
  const card = page.locator(".tcard").first();
  if (await card.isVisible().catch(() => false)) {
    console.log("Clicking first goal card...");
    await card.click();
    await page.waitForTimeout(2000);
  } else {
    console.log("No .tcard found, trying .goal-row...");
    const goalRow = page.locator(".goal-row").first();
    if (await goalRow.isVisible().catch(() => false)) {
      await goalRow.click();
      await page.waitForTimeout(2000);
    }
  }

  console.log("Finished capture attempt.");
  await browser.close();
})();
