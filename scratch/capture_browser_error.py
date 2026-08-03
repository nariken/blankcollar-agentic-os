import asyncio
from playwright.async_api import async_playwright

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page()

        page.on("console", lambda msg: print(f"[BROWSER LOG {msg.type}]: {msg.text}"))
        page.on("pageerror", lambda err: print(f"[BROWSER UNCAUGHT ERROR]: {err}"))

        print("Navigating to http://website:80 ...")
        try:
            await page.goto("http://website:80", wait_until="networkidle", timeout=10000)
        except Exception as e:
            print(f"Goto error: {e}")
            await page.goto("http://website:80", timeout=10000)

        await page.wait_for_timeout(1000)

        # Close onboarding if open
        try:
            close_btn = page.locator("button[aria-label='Close']")
            if await close_btn.is_visible():
                print("Closing onboarding modal...")
                await close_btn.click()
                await page.wait_for_timeout(500)
        except Exception as e:
            print(f"Close modal exception: {e}")

        # Navigate to Board / Kanban
        try:
            print("Clicking Board...")
            board_btn = page.locator("text=Board").first
            if await board_btn.is_visible():
                await board_btn.click()
                await page.wait_for_timeout(1000)
        except Exception as e:
            print(f"Click Board exception: {e}")

        # Find and click a goal card
        try:
            card = page.locator(".tcard").first
            if await card.is_visible():
                print("Clicking goal card...")
                await card.click()
                await page.wait_for_timeout(2000)
            else:
                print("No .tcard visible!")
        except Exception as e:
            print(f"Click card exception: {e}")

        print("Done capturing.")
        await browser.close()

if __name__ == "__main__":
    asyncio.run(main())
