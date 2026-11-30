import { test, expect } from "@playwright/test";

test("login, main view, drawer, window toggle, logout", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await page.getByLabel("Password").fill("wrong");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText("Wrong password.");
  await page.getByLabel("Password").fill("e2e-pw");
  await page.getByRole("button", { name: "Sign in" }).click();
  const cards = page.locator(".card");
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toContainText("Grok Bot");
  await expect(cards.nth(1)).toContainText("Claude Code");
  await expect(cards.nth(2)).toContainText("Codex");
  await expect(cards.locator(".big").first()).toHaveText(/^\d+$/);
  await expect(page.locator(".att.urgent").first()).toBeVisible();
  await page.screenshot({ path: "shots/main-1440.png", fullPage: true });
  await page.locator(".att").first().click();
  await expect(page.locator("#drawer")).toBeVisible();
  await expect(page.locator("#drawer")).toContainText("Flags");
  await page.keyboard.press("Escape");
  await expect(page.locator("#drawer")).toBeHidden();
  await page.getByRole("button", { name: "7 days" }).click();
  await expect(cards.nth(1)).toContainText("7 days");
  await expect(page.locator("body")).not.toContainText("SYNTHETIC PROMPT");
  await page.getByRole("link", { name: "Log out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
});
