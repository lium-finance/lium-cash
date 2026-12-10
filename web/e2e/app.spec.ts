import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { usePricesFixture } from './prices';
import { buyerKey, connect, injectWallet } from './wallet';

const SHOTS = '../docs/lium-cash/screenshots';
const key = buyerKey();

/** WCAG 2.2 AA (DT11): no serious or critical violations. */
async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}-${test.info().project.name}.png`, fullPage: true });

/**
 * What a tNVDAc plan of `dollars` over 6 payments asks for today, e.g. "$250.00". The share comes from the menu
 * the page loads, which is regenerated daily. Call before page.goto, await after.
 */
function payToday(page: Page, dollars: number): Promise<string> {
  return page.waitForResponse((r) => r.ok() && /\/menu(-\d+\.json)?$/.test(new URL(r.url()).pathname)).then(async (r) => {
    const body = await r.json();
    const stocks: { symbol: string; terms: { periods: number; downBps: number }[] }[] = (body.menu ?? body).stocks;
    const { downBps } = stocks.find((s) => s.symbol === 'tNVDAc')!.terms.find((t) => t.periods === 6)!;
    return `$${((dollars * downBps) / 10_000).toFixed(2)}`;
  });
}

test.beforeEach(async ({ page }) => {
  await usePricesFixture(page);
});

test('stocks: rows with the day move, sparklines and pills (Paper 30 Nov)', async ({ page }) => {
  await page.goto('/');
  const rows = page.locator('a.stock-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('% now');
  for (let i = 0; i < 3; i++) await expect(rows.nth(i).locator('.row-sub').first()).toContainText('$'); // live feed prices
  await expect(page.locator('.today > svg')).toHaveCount(3);
  await expect(page.locator('.move-pill').first()).toHaveText(/^[+−]\d+\.\d\d%$/);
  await expect(page.getByRole('link', { name: 'Have a plan? Manage it' })).toBeVisible();
  await axe(page);
  await shot(page, 'stocks');
});

test('set your plan: chart with ranges, amount clamp, numbers from PlanBook', async ({ page }) => {
  const today = payToday(page, 1000);
  await page.goto('/plan/tNVDAc');
  await expect(page.locator('#stock-h + p')).toContainText('$');
  const chart = page.getByRole('img', { name: /NVIDIA, one day/ });
  await expect(chart).toBeVisible();
  await expect(page.getByRole('button', { name: '1D' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '1W' }).click();
  await expect(page.getByRole('button', { name: '1W' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('img', { name: /NVIDIA, past week/ })).toBeVisible();
  await page.getByRole('button', { name: '1D' }).click();

  // $1,000 Pay in 6: the menu's share today, then the instalments PlanBook computes, and the total.
  await expect(page.locator('#deal-h + .money')).toHaveText(await today);
  await expect(page.locator('.kv-total dd')).toHaveText(/^\$1,0\d\d\.\d\d$/);

  const amount = page.getByLabel('Amount in dollars');
  await amount.fill('2500');
  await expect(page.locator('#amount-help')).toHaveText('Up to $1,000 per plan during launch.');
  await amount.blur();
  await expect(amount).toHaveValue('1,000');
  await amount.fill('20');
  await expect(page.locator('#amount-help')).toHaveText('The smallest plan is $50.');
  await amount.fill('1000');
  await axe(page);
  await shot(page, 'set-plan');
});

test.describe('with the test buyer wallet', () => {
  test.skip(!key, 'set E2E_BUYER_KEY_FILE to a Base Sepolia test key');

  test('your plans: cards with progress, then a plan page', async ({ page }) => {
    await injectWallet(page, key!);
    await page.goto('/plans');
    await connect(page);
    const card = page.locator('a.card').first();
    await expect(card).toBeVisible();
    await expect(page.locator('a.card .row-sub').first()).toBeVisible();
    await axe(page);
    await shot(page, 'your-plans');
    await card.click();
    await expect(page.locator('.card .money').first()).toContainText('tNVDAc');
    await axe(page);
    await shot(page, 'your-plan');
  });

  test('access sheet before the first plan: checks, acknowledgement, keyboard', async ({ page }) => {
    await injectWallet(page, key!);
    const today = payToday(page, 1000);
    await page.goto('/plan/tNVDAc');
    await connect(page);
    await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lium.ack')).forEach((k) => localStorage.removeItem(k)));
    await page.reload();
    const pay = page.getByRole('button', { name: `Pay ${await today} USDC`, exact: true });
    await expect(pay).toBeEnabled();
    await pay.click();
    const sheet = page.getByRole('dialog', { name: 'Before your first plan' });
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText('not needed on the test network');
    const go = sheet.getByRole('button', { name: 'Continue to pay' });
    await expect(go).toBeDisabled();
    await sheet.getByRole('checkbox').check();
    await sheet.getByRole('button', { name: 'I understand' }).click();
    await expect(go).toBeEnabled();
    await axe(page);
    await shot(page, 'access-sheet');
    for (let i = 0; i < 6; i++) await page.keyboard.press('Tab'); // focus stays inside the sheet
    expect(await sheet.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(pay).toBeFocused(); // focus returns to Pay
  });

  test('reminders: Remind me, a signed email request, the code, then "Reminders on"', async ({ page }) => {
    const w = await injectWallet(page, key!);
    let status = { on: false, email: false, telegram: false, pendingEmail: false, channels: { email: true, telegram: true } };
    const posts: Record<string, unknown>[] = [];
    // The live channels (Resend, Telegram) are not set up yet, so the API is a fake; the wallet signature is real.
    await page.route('**/api/reminders**', async (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ json: status });
      const body = route.request().postDataJSON();
      posts.push(body);
      if (body.action === 'email') {
        status = { ...status, pendingEmail: true };
        return route.fulfill({ json: { sent: true } });
      }
      if (body.action === 'verify') {
        status = { ...status, on: true, email: true, pendingEmail: false };
        return route.fulfill({ json: status });
      }
      return route.fulfill({ status: 400, json: { error: 'bad_request', message: 'Unknown action.' } });
    });
    await page.goto('/plans');
    await connect(page);
    const row = page.locator('.remind-row');
    await expect(row).toContainText('Get a reminder before each payment.');
    await row.getByRole('button', { name: 'Remind me' }).click();
    const sheet = page.getByRole('dialog', { name: 'Payment reminders' });
    await expect(sheet).toBeVisible();
    await sheet.getByLabel('Email address').fill(' Buyer@Example.com ');
    await sheet.getByRole('button', { name: 'Send code' }).click();
    await expect(sheet.getByLabel('6-digit code from the email')).toBeVisible();
    // The request carries the normalised address and a signature by this wallet over exactly that change.
    const { verifyMessage } = await import('viem');
    const { reminderMessage } = await import('../api/_lib/reminderMessage');
    const sent = posts[0] as { email: string; issued: string; signature: `0x${string}`; wallet: `0x${string}` };
    expect(sent.email).toBe('buyer@example.com');
    expect(await verifyMessage({ address: w.address, message: reminderMessage({ action: 'email', wallet: sent.wallet, email: sent.email, issued: sent.issued }), signature: sent.signature })).toBe(true);
    await axe(page);
    await sheet.getByLabel('6-digit code from the email').fill('123456');
    await sheet.getByRole('button', { name: 'Confirm' }).click();
    await expect(sheet.getByText('On', { exact: true })).toBeVisible();
    // The calendar and AI agent links sit under the message channels and carry this wallet.
    await expect(sheet.getByRole('textbox', { name: 'Calendar' })).toHaveValue(new RegExp(`/api/agent/calendar\\?wallet=${w.address}$`));
    await expect(sheet.getByRole('textbox', { name: 'AI agent' })).toHaveValue(new RegExp(`/api/agent/plans\\?wallet=${w.address}$`));
    await shot(page, 'reminders');
    await sheet.getByRole('button', { name: 'Done' }).click();
    await expect(row).toContainText('Reminders on: before each payment, by email.');
  });

  test('reminders with no email or Telegram set up: the calendar and AI agent links still show', async ({ page, context }) => {
    const w = await injectWallet(page, key!);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined);
    await page.route('**/api/reminders**', (route) => route.fulfill({ json: { on: false, email: false, telegram: false, pendingEmail: false, channels: { email: false, telegram: false } } }));
    await page.goto('/plans');
    await connect(page);
    const row = page.locator('.remind-row');
    await expect(row).toContainText('See every due date in your calendar or your AI agent.');
    await row.getByRole('button', { name: 'Set up' }).click();
    const sheet = page.getByRole('dialog', { name: 'Payment reminders' });
    await expect(sheet.getByRole('heading', { name: 'Email' })).toHaveCount(0);
    await expect(sheet.getByRole('heading', { name: 'Telegram' })).toHaveCount(0);
    const calendar = sheet.getByRole('textbox', { name: 'Calendar' });
    await expect(calendar).toHaveValue(new RegExp(`/api/agent/calendar\\?wallet=${w.address}$`));
    await expect(sheet.getByRole('textbox', { name: 'AI agent' })).toHaveValue(new RegExp(`/api/agent/plans\\?wallet=${w.address}$`));
    await sheet.getByRole('button', { name: 'Copy link' }).first().click();
    await expect(sheet.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await calendar.inputValue());
    await expect(sheet).not.toContainText(/email or Telegram/); // that promise belongs to the message channels only
    await axe(page);
    await shot(page, 'reminders-links');
  });

  test('opens a $50 plan on Base Sepolia (E2E_TX=1)', async ({ page }) => {
    test.skip(process.env.E2E_TX !== '1', 'sends real test-network transactions; set E2E_TX=1');
    test.setTimeout(240_000);
    await page.clock.setFixedTime(new Date()); // the quote's expiry is checked against real time
    const w = await injectWallet(page, key!);
    const today = payToday(page, 50);
    await page.goto('/plan/tNVDAc');
    await connect(page);
    await page.getByLabel('Amount in dollars').fill('50');
    const pay = page.getByRole('button', { name: `Pay ${await today} USDC`, exact: true });
    await expect(pay).toBeEnabled();
    await pay.click();
    const sheet = page.getByRole('dialog', { name: 'Before your first plan' });
    if (await sheet.isVisible().catch(() => false)) {
      if (await sheet.getByRole('checkbox').isEnabled()) {
        await sheet.getByRole('checkbox').check();
        await sheet.getByRole('button', { name: 'I understand' }).click();
      }
      await sheet.getByRole('button', { name: 'Continue to pay' }).click();
    }
    await expect(page).toHaveURL(/\/plans\/\d+$/, { timeout: 180_000 });
    expect(w.sent.length).toBeGreaterThanOrEqual(1);
    await expect(page.locator('.card .label').first()).toHaveText('Locked for you');
    await shot(page, 'plan-opened');
  });
});
