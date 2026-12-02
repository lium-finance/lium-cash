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
  await page.goto('/plan/tNVDAc');
  await expect(page.locator('#stock-h + p')).toContainText('$');
  const chart = page.getByRole('img', { name: /NVIDIA, one day/ });
  await expect(chart).toBeVisible();
  await expect(page.getByRole('button', { name: '1D' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '1W' }).click();
  await expect(page.getByRole('button', { name: '1W' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('img', { name: /NVIDIA, past week/ })).toBeVisible();
  await page.getByRole('button', { name: '1D' }).click();

  // $1,000 Pay in 6 at 25%: $250 today, then the instalments PlanBook computes, and the total.
  await expect(page.locator('#deal-h + .money')).toHaveText('$250.00');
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
    await page.goto('/plan/tNVDAc');
    await connect(page);
    await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('lium.ack')).forEach((k) => localStorage.removeItem(k)));
    await page.reload();
    const pay = page.getByRole('button', { name: /^Pay \$250\.00 USDC$/ });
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

  test('opens a $50 plan on Base Sepolia (E2E_TX=1)', async ({ page }) => {
    test.skip(process.env.E2E_TX !== '1', 'sends real test-network transactions; set E2E_TX=1');
    test.setTimeout(240_000);
    await page.clock.setFixedTime(new Date()); // the quote's expiry is checked against real time
    const w = await injectWallet(page, key!);
    await page.goto('/plan/tNVDAc');
    await connect(page);
    await page.getByLabel('Amount in dollars').fill('50');
    const pay = page.getByRole('button', { name: /^Pay \$12\.50 USDC$/ });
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
