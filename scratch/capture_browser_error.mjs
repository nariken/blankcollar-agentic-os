import { chromium } from "playwright";

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  console.log("Navigating to http://localhost:3005...");
  await page.goto("http://localhost:3005", { waitUntil: "networkidle" });

  const closeBtn = page.locator("button[aria-label='Close']");
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
    await page.waitForTimeout(500);
  }

  console.log("Navigating to Board...");
  const boardNav = page.locator("text=Board").first();
  if (await boardNav.isVisible().catch(() => false)) {
    await boardNav.click();
    await page.waitForTimeout(1000);
  }

  console.log("Opening goal card...");
  const card = page.locator("[class*='card'], [class*='goal']").first();
  if (await card.isVisible().catch(() => false)) {
    await card.click();
    await page.waitForTimeout(1500);
  }

  console.log("Clicking 'Re-plan' or 'Plan with Chief'...");
  const replanBtn = page.locator("button:has-text('Re-plan'), button:has-text('Plan with Chief')").first();
  if (await replanBtn.isVisible().catch(() => false)) {
    await replanBtn.click();
    await page.waitForTimeout(2500);
  }

  console.log("Clicking 'Dispatch ready'...");
  const dispatchBtn = page.locator("button:has-text('Dispatch ready')").first();
  if (await dispatchBtn.isVisible().catch(() => false)) {
    await dispatchBtn.click();
    await page.waitForTimeout(3000);
  }

  await page.screenshot({ path: "scratch/dispatch_result.png" });
  console.log("Saved screenshot scratch/dispatch_result.png");
  await browser.close();
})();
