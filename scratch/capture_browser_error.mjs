import { chromium } from "playwright";

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  console.log("Navigating to http://localhost:3005...");
  await page.goto("http://localhost:3005", { waitUntil: "networkidle" });

  const closeBtn = page.locator("button[aria-label='Close']");
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click({ force: true });
    await page.waitForTimeout(500);
  }

  console.log("Navigating to Board...");
  const boardNav = page.locator("text=Board").first();
  if (await boardNav.isVisible().catch(() => false)) {
    await boardNav.click({ force: true });
    await page.waitForTimeout(1000);
  }

  console.log("Opening Decision goal...");
  const card = page.locator("[class*='card'], [class*='goal']").first();
  if (await card.isVisible().catch(() => false)) {
    await card.click({ force: true });
    await page.waitForTimeout(1500);
  }

  console.log("Testing MOP-202 Decision Record Editor...");
  const editBtn = page.locator("button:has-text('Edit Record')").first();
  if (await editBtn.isVisible().catch(() => false)) {
    await editBtn.click({ force: true });
    await page.waitForTimeout(500);

    const inputs = page.locator("input[type='text']");
    if (await inputs.count() > 0) {
      await inputs.first().fill("Option A: PostgreSQL Managed Cluster");
    }

    const textareas = page.locator("textarea");
    if (await textareas.count() > 0) {
      await textareas.first().fill("Selected Option A due to lower maintenance overhead and zero-downtime failover.");
    }

    const saveBtn = page.locator("button:has-text('Save Decision')").first();
    if (await saveBtn.isVisible().catch(() => false)) {
      await saveBtn.click({ force: true });
      await page.waitForTimeout(2000);
    }
  }

  await page.screenshot({ path: "scratch/decision_record_result.png" });
  console.log("Saved screenshot scratch/decision_record_result.png");
  await browser.close();
})();
