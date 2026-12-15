import { Hono } from 'hono';
import type { AppBindings, EbayAccount, SyncRun } from '../../types';
import { createSession, getAdmin, revokeSessionsForUser, validateNewPassword, verifyCsrf } from '../../lib/admin-auth';
import { AdminLayout, CsrfField } from '../../ui/admin-layout';
import { getAllSettings, setSetting } from '../../lib/settings';
import { hashPassword, verifyPassword } from '../../lib/crypto';
import { runEbaySync } from '../../lib/ebay/sync';
import { sellerConnected } from '../../lib/ebay/oauth';
import { FREE_STORAGE_BYTES, formatBytes, getMediaUsage, recalculateUsage } from '../../lib/media';
import { clampInt, poundsToPence } from '../../lib/util';
import { formatPence, normalisePriceTiers, penceToInput, websitePriceFromEbay, type PriceTier } from '../../lib/money';

/** Store settings, eBay accounts, sync control, secret status, own password. */
export const settings = new Hono<AppBindings>();

function flashOf(c: { req: { query: (k: string) => string | undefined } }) {
  return { msg: c.req.query('msg') ?? null, err: c.req.query('err') ?? null };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * A number from a form field ("£3.49") or a stored setting (already a number).
 * Blank or unreadable input gives the fallback, never 0: saved settings come
 * back from D1 as numbers, and treating them as text once showed every one as 0.
 */
export function asNumber(v: unknown, fallback: number): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  const raw = str(v).replace(/[£,\s]/g, '');
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** Most price bands the Settings form offers. */
const MAX_PRICE_BANDS = 10;

/**
 * Reads one band's "take off" box and its £ / % choice. A £ amount must be
 * smaller than the band's own price (so an item can't go free); a percentage
 * must be above 0 and below 100. Returns null when it isn't usable.
 */
function readTierOff(raw: string, unit: string, underPence: number | null): { offPence: number; offPercent?: number } | null {
  if (unit === 'percent') {
    const pct = Number(raw.replace(/[%\s]/g, ''));
    if (!Number.isFinite(pct)) return null;
    const rounded = Math.round(pct * 100) / 100;
    return rounded > 0 && rounded < 100 ? { offPence: 0, offPercent: rounded } : null;
  }
  const off = poundsToPence(raw);
  if (off === null || off <= 0 || (underPence !== null && off >= underPence)) return null;
  return { offPence: off };
}

/** What the "take off" box shows for a saved band: its percentage, or its £ amount. */
function tierOffInput(t: PriceTier): string {
  return t.offPercent ? String(t.offPercent) : penceToInput(t.offPence);
}

/** Reads the price band rows from the Settings form. Rows left blank are skipped. */
export function readPriceTiers(body: Record<string, unknown>): { tiers: PriceTier[]; skipped: number } {
  const tiers: PriceTier[] = [];
  let skipped = 0;
  for (let i = 0; i < MAX_PRICE_BANDS; i++) {
    const underRaw = str(body[`tier_under_${i}`]).trim();
    const offRaw = str(body[`tier_off_${i}`]).trim();
    if (!underRaw && !offRaw) continue;
    const under = poundsToPence(underRaw);
    const tier = readTierOff(offRaw, str(body[`tier_unit_${i}`]), under);
    if (under === null || under <= 0 || !tier) {
      skipped++;
      continue;
    }
    tiers.push({ underPence: under, ...tier });
  }
  const elseRaw = str(body.tier_else_off).trim();
  if (elseRaw) {
    const tier = readTierOff(elseRaw, str(body.tier_else_unit), null);
    if (tier) tiers.push({ underPence: null, ...tier });
    else skipped++;
  }
  return { tiers: normalisePriceTiers(tiers), skipped };
}

const SECRET_KEYS = [
  'SESSION_SECRET',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'EBAY_CLIENT_ID',
  'EBAY_CLIENT_SECRET',
  'PARCEL2GO_CLIENT_ID',
  'PARCEL2GO_CLIENT_SECRET',
] as const;

settings.get('/', async (c) => {
  const admin = getAdmin(c);
  const flash = flashOf(c);
  const mediaUsage = await getMediaUsage(c.env);
  const [s, accountsRes, runsRes] = await Promise.all([
    getAllSettings(c.env),
    c.env.DB.prepare('SELECT * FROM ebay_accounts ORDER BY id ASC').all<EbayAccount>(),
    c.env.DB.prepare('SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 20').all<SyncRun>(),
  ]);
  const accounts = accountsRes.results ?? [];
  const runs = runsRes.results ?? [];
  const tiers = normalisePriceTiers(s['ebay.price_tiers']);
  const bands = tiers.filter((t) => t.underPence !== null);
  const elseTier = tiers.find((t) => t.underPence === null);
  const bandRows = Array.from({ length: Math.min(MAX_PRICE_BANDS, Math.max(4, bands.length + 2)) }, (_, i) => bands[i] ?? null);
  const examples = [499, 899, 1499, 2999].map((p) => ({ ebay: p, site: websitePriceFromEbay(p, 0, tiers) }));

  return c.html(
    <AdminLayout title="Settings" active="settings" admin={admin} msg={flash.msg} err={flash.err}>
      <div class="admin-head">
        <h1>Settings</h1>
      </div>

      <form method="post" action="/admin/settings" class="admin-panel stack">
        <CsrfField token={admin.csrf} />
        <h3>Store</h3>
        <div class="admin-grid cols-2">
          <div class="field">
            <label for="store_name">Store name</label>
            <input id="store_name" name="store_name" type="text" value={String(s['store.name'] ?? '')} />
          </div>
          <div class="field">
            <label for="store_tagline">Tagline</label>
            <input id="store_tagline" name="store_tagline" type="text" value={String(s['store.tagline'] ?? '')} />
          </div>
          <div class="field">
            <label for="store_email">Contact email</label>
            <input id="store_email" name="store_email" type="email" value={String(s['store.email'] ?? '')} />
          </div>
          <div class="field">
            <label for="store_phone">Contact phone</label>
            <input id="store_phone" name="store_phone" type="text" value={String(s['store.phone'] ?? '')} />
          </div>
        </div>
        <div class="field">
          <label for="store_address">Contact address</label>
          <textarea id="store_address" name="store_address" rows={2}>
            {String(s['store.address'] ?? '')}
          </textarea>
        </div>

        <h3>Legal &amp; business details</h3>
        <p class="field-hint">
          These appear on your public Contact and Terms pages. Selling online to UK consumers, you have to
          show a trading name and a geographic postal address, plus your company number and registered
          office if you trade as a limited company, and your VAT number if you are registered. Anything you
          leave blank is simply not shown. This is <strong>not</strong> the collection address above — that
          one is only given to the courier.
        </p>
        <div class="admin-grid cols-2">
          <div class="field">
            <label for="legal_trading_name">Trading name</label>
            <input
              id="legal_trading_name"
              name="legal_trading_name"
              type="text"
              value={String(s['legal.trading_name'] ?? '')}
              placeholder="27beauty"
            />
          </div>
          <div class="field">
            <label for="legal_company_name">Registered company name</label>
            <input
              id="legal_company_name"
              name="legal_company_name"
              type="text"
              value={String(s['legal.company_name'] ?? '')}
              placeholder="27Beauty Ltd"
            />
          </div>
          <div class="field">
            <label for="legal_company_number">Company number</label>
            <input
              id="legal_company_number"
              name="legal_company_number"
              type="text"
              value={String(s['legal.company_number'] ?? '')}
              placeholder="12345678"
            />
          </div>
          <div class="field">
            <label for="legal_vat_number">VAT number</label>
            <input
              id="legal_vat_number"
              name="legal_vat_number"
              type="text"
              value={String(s['legal.vat_number'] ?? '')}
              placeholder="Leave blank if not registered"
            />
          </div>
        </div>
        <div class="field">
          <label for="legal_registered_address">Public postal address</label>
          <textarea id="legal_registered_address" name="legal_registered_address" rows={2}>
            {String(s['legal.registered_address'] ?? '')}
          </textarea>
          <p class="field-hint">Shown publicly. Use a registered office or business address if you have one.</p>
        </div>

        <h3>Shipping &amp; checkout</h3>
        <div class="admin-grid cols-3">
          <div class="field">
            <label for="shipping_flat">Flat shipping (£)</label>
            <input
              id="shipping_flat"
              name="shipping_flat"
              type="text"
              value={(asNumber(s['shipping.flat_pence'], 349) / 100).toFixed(2)}
            />
          </div>
          <div class="field">
            <label for="shipping_free">Free delivery threshold (£, 0 = off)</label>
            <input
              id="shipping_free"
              name="shipping_free"
              type="text"
              value={(asNumber(s['shipping.free_threshold_pence'], 0) / 100).toFixed(2)}
            />
          </div>
          <div class="field">
            <label for="coupon_default_percent">Default QR coupon %</label>
            <input
              id="coupon_default_percent"
              name="coupon_default_percent"
              type="number"
              min="0"
              max="100"
              value={String(asNumber(s['coupon.default_percent'], 10))}
            />
          </div>
        </div>
        <div class="admin-grid cols-3">
          <div class="checkbox-row field">
            <input id="checkout_enabled" type="checkbox" name="checkout_enabled" value="1" checked={s['checkout.enabled'] !== false} />
            <label for="checkout_enabled">Checkout enabled</label>
          </div>
          <div class="checkbox-row field">
            <input id="ebay_sync_enabled" type="checkbox" name="ebay_sync_enabled" value="1" checked={Boolean(s['ebay.sync_enabled'])} />
            <label for="ebay_sync_enabled">eBay sync enabled</label>
          </div>
          <div class="checkbox-row field">
            <input id="ebay_auto_publish" type="checkbox" name="ebay_auto_publish" value="1" checked={s['ebay.auto_publish'] !== false} />
            <label for="ebay_auto_publish">Auto-publish new eBay listings</label>
          </div>
          <div class="checkbox-row field">
            <input id="parcel2go_enabled" type="checkbox" name="parcel2go_enabled" value="1" checked={Boolean(s['parcel2go.enabled'])} />
            <label for="parcel2go_enabled">Book shipping with Parcel2Go from order pages</label>
          </div>
        </div>
        <h3>Website prices for eBay and Amazon items</h3>
        <p class="muted">
          Take a set amount (£) or a percentage (%) off the eBay or Amazon price, by price band. An item goes in the first band its marketplace price is under. Amazon prices are used for products added from Amazon.
          A price you change on a product's page is locked and never overwritten. Changes apply at the next eBay sync.
        </p>
        <div class="tier-list">
          {bandRows.map((band, i) => (
            <div class="tier-row">
              <label for={`tier_under_${i}`}>Under</label>
              <input
                id={`tier_under_${i}`}
                name={`tier_under_${i}`}
                type="text"
                inputmode="decimal"
                placeholder={i === 0 ? '6.00' : ''}
                value={band ? penceToInput(band.underPence) : ''}
              />
              <label for={`tier_off_${i}`}>take off</label>
              <input
                id={`tier_off_${i}`}
                name={`tier_off_${i}`}
                type="text"
                inputmode="decimal"
                placeholder={i === 0 ? '0.40' : ''}
                value={band ? tierOffInput(band) : ''}
              />
              <select name={`tier_unit_${i}`} aria-label="Pounds or percent">
                <option value="pounds" selected={!band?.offPercent}>£</option>
                <option value="percent" selected={Boolean(band?.offPercent)}>%</option>
              </select>
            </div>
          ))}
          <div class="tier-row">
            <label for="tier_else_off">Everything else: take off</label>
            <input id="tier_else_off" name="tier_else_off" type="text" inputmode="decimal" value={elseTier ? tierOffInput(elseTier) : ''} />
            <select name="tier_else_unit" aria-label="Pounds or percent">
              <option value="pounds" selected={!elseTier?.offPercent}>£</option>
              <option value="percent" selected={Boolean(elseTier?.offPercent)}>%</option>
            </select>
          </div>
        </div>
        <p class="field-hint">
          Leave a row blank to remove it.{' '}
          {tiers.length
            ? `For example: ${examples.map((e) => `${formatPence(e.ebay)} on eBay → ${formatPence(e.site)}`).join(' · ')}.`
            : 'No bands set: the website charges the eBay price.'}
        </p>

        <h3>Parcel2Go default parcel size</h3>
        <p class="muted">
          Used for any product without its own parcel size (set on each product's edit page). You can
          still adjust the parcel on each order before getting quotes.
        </p>
        <div class="admin-grid cols-4">
          <div class="field">
            <label for="p2g_weight">Weight (kg)</label>
            <input id="p2g_weight" name="p2g_weight" type="number" step="0.1" min="0.1"
              value={String(asNumber(s['parcel2go.default_weight_kg'], 1))} />
          </div>
          <div class="field">
            <label for="p2g_length">Length (cm)</label>
            <input id="p2g_length" name="p2g_length" type="number" min="1"
              value={String(asNumber(s['parcel2go.default_length_cm'], 30))} />
          </div>
          <div class="field">
            <label for="p2g_width">Width (cm)</label>
            <input id="p2g_width" name="p2g_width" type="number" min="1"
              value={String(asNumber(s['parcel2go.default_width_cm'], 20))} />
          </div>
          <div class="field">
            <label for="p2g_height">Height (cm)</label>
            <input id="p2g_height" name="p2g_height" type="number" min="1"
              value={String(asNumber(s['parcel2go.default_height_cm'], 5))} />
          </div>
        </div>

        <button class="btn" type="submit">
          Save settings
        </button>
      </form>

      <div class="admin-panel">
        <h3>Image storage</h3>
        <p class="muted">
          Product photos live in Cloudflare R2. Cloudflare gives 10&nbsp;GB free but has no hard
          spending cap, so the shop enforces its own limit and refuses uploads that would cross it.
        </p>
        <div class="usage-bar" role="img"
             aria-label={`${mediaUsage.percentUsed}% of the image storage limit used`}>
          <span
            class={`usage-fill${mediaUsage.percentUsed >= 90 ? ' usage-fill-bad' : mediaUsage.percentUsed >= 70 ? ' usage-fill-warn' : ''}`}
            style={`width:${Math.max(mediaUsage.percentUsed, 2)}%`}
          />
        </div>
        <p>
          <strong>
            {formatBytes(mediaUsage.bytesUsed)} of {formatBytes(mediaUsage.budgetBytes)}
          </strong>{' '}
          used across {mediaUsage.objectCount} image{mediaUsage.objectCount === 1 ? '' : 's'} —{' '}
          {formatBytes(mediaUsage.remainingBytes)} left.
        </p>
        <form method="post" action="/admin/settings/media" class="row">
          <CsrfField token={admin.csrf} />
          <div class="field" style="margin-bottom:0">
            <label for="media_budget_mb">Limit (MB)</label>
            <input
              id="media_budget_mb"
              name="media_budget_mb"
              type="number"
              min="10"
              max={String(FREE_STORAGE_BYTES / 1000 ** 2)}
              step="10"
              value={String(Math.round(mediaUsage.budgetBytes / 1000 ** 2))}
            />
            <p class="field-hint">
              Set to Cloudflare's free 10&nbsp;GB, the most it can go without costing money. Lower it only if you want a smaller cap.
            </p>
          </div>
          <button class="btn btn-secondary" type="submit" name="action" value="save">
            Save limit
          </button>
          <button class="btn btn-secondary" type="submit" name="action" value="recount">
            Recount from R2
          </button>
        </form>
      </div>

      <div class="admin-panel">
        <h3>Secrets</h3>
        <p class="muted">Configured via <code>wrangler secret put</code>. Values are never shown here.</p>
        {SECRET_KEYS.map((key) => (
          <div class="secret-status">
            <span>{key}</span>
            {c.env[key] ? <span class="secret-set">set</span> : <span class="secret-unset">not set</span>}
          </div>
        ))}
      </div>

      <div class="admin-panel">
        <div class="admin-head" style="margin-bottom:10px;">
          <h3 style="margin:0;">eBay accounts</h3>
          <div class="actions">
            <a class="btn btn-secondary btn-sm" href="/admin/channels">
              Sales channels →
            </a>
          </div>
        </div>
        <p class="muted small">
          <strong>Connect</strong> sends you to eBay to sign in as that shop, so the website can read its orders and
          update its stock.
          {c.env.EBAY_RUNAME ? null : ' Waiting on the eBay RuName (see docs/central-stock.md) before shops can be connected.'}
        </p>
        <div class="admin-table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>Label</th>
                <th>Seller</th>
                <th>Mode</th>
                <th class="num">Markup %</th>
                <th>Auto-publish</th>
                <th>Active</th>
                <th>Last sync</th>
                <th>eBay sign-in</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((a) => (
                <tr>
                  <td>
                    <form method="post" action={`/admin/settings/ebay-accounts/${a.id}`} class="row" style="gap:6px;">
                      <CsrfField token={admin.csrf} />
                      <input type="text" name="label" value={a.label} style="min-width:110px;" />
                      <input type="text" name="seller_username" value={a.seller_username ?? ''} placeholder="username" style="min-width:110px;" />
                      <select name="mode">
                        <option value="browse" selected={a.mode === 'browse'}>
                          browse
                        </option>
                        <option value="sell" selected={a.mode === 'sell'}>
                          sell
                        </option>
                      </select>
                      <input type="number" name="markup_percent" value={a.markup_percent} style="width:70px;" />
                      <label class="checkbox-row" style="margin:0;">
                        <input type="checkbox" name="auto_publish" value="1" checked={a.auto_publish === 1} /> auto
                      </label>
                      <label class="checkbox-row" style="margin:0;">
                        <input type="checkbox" name="active" value="1" checked={a.active === 1} /> active
                      </label>
                      <button class="btn btn-sm btn-secondary" type="submit">
                        Save
                      </button>
                    </form>
                  </td>
                  <td class="faint">{a.seller_username ?? '—'}</td>
                  <td>{a.mode}</td>
                  <td class="num">{a.markup_percent}</td>
                  <td>{a.auto_publish ? 'yes' : 'no'}</td>
                  <td>{a.active ? 'yes' : 'no'}</td>
                  <td class="faint">{a.last_sync_at ?? 'never'}</td>
                  <td>
                    <span class="row" style="gap:6px;">
                      <span class={`pill ${sellerConnected(a) ? 'pill-ok' : 'pill-warn'}`}>
                        {sellerConnected(a) ? 'connected' : 'not connected'}
                      </span>
                      {c.env.EBAY_RUNAME ? (
                        <a class="btn btn-sm" href={`/admin/channels/ebay/connect?account=${a.id}`}>
                          {sellerConnected(a) ? 'Reconnect' : 'Connect'}
                        </a>
                      ) : null}
                    </span>
                  </td>
                  <td>
                    <form method="post" action={`/admin/settings/ebay-accounts/${a.id}/delete`}>
                      <CsrfField token={admin.csrf} />
                      <button class="btn btn-sm btn-danger" type="submit">
                        Delete
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <h4 style="margin-top:16px;">Add an account</h4>
        <form method="post" action="/admin/settings/ebay-accounts" class="admin-grid cols-3">
          <CsrfField token={admin.csrf} />
          <div class="field">
            <label for="new_label">Label</label>
            <input id="new_label" name="label" type="text" required />
          </div>
          <div class="field">
            <label for="new_seller">Seller username</label>
            <input id="new_seller" name="seller_username" type="text" />
          </div>
          <div class="field">
            <label for="new_mode">Mode</label>
            <select id="new_mode" name="mode">
              <option value="browse">browse</option>
              <option value="sell">sell</option>
            </select>
          </div>
          <div class="field" style="align-self:end;">
            <button class="btn btn-secondary" type="submit">
              Add account
            </button>
          </div>
        </form>
      </div>

      <div class="admin-panel">
        <div class="admin-head" style="margin-bottom:10px;">
          <h3 style="margin:0;">eBay sync</h3>
          <form method="post" action="/admin/settings/sync">
            <CsrfField token={admin.csrf} />
            <button class="btn" type="submit">
              Sync now
            </button>
          </form>
        </div>
        <div class="admin-table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>Started</th>
                <th>Trigger</th>
                <th>Status</th>
                <th class="num">Created</th>
                <th class="num">Updated</th>
                <th class="num">Ended</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr>
                  <td class="nowrap">{r.started_at}</td>
                  <td>{r.trigger}</td>
                  <td>
                    <span class={`pill ${r.status === 'ok' ? 'pill-ok' : r.status === 'error' ? 'pill-bad' : 'pill-warn'}`}>{r.status}</span>
                  </td>
                  <td class="num">{r.created_count}</td>
                  <td class="num">{r.updated_count}</td>
                  <td class="num">{r.ended_count}</td>
                  <td class="faint">{r.message ?? ''}</td>
                </tr>
              ))}
              {!runs.length ? (
                <tr>
                  <td colSpan={7} class="center muted" style="padding:24px;">
                    No sync runs yet.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </AdminLayout>,
  );
});

settings.post('/', async (c) => {
  const body = await c.req.parseBody();
  if (!verifyCsrf(c, typeof body._csrf === 'string' ? body._csrf : undefined)) {
    return c.redirect('/admin/settings?err=' + encodeURIComponent('Your session expired — please try again.'), 303);
  }
  const priceTiers = readPriceTiers(body);
  await Promise.all([
    setSetting(c.env, 'ebay.price_tiers', priceTiers.tiers),
    setSetting(c.env, 'store.name', str(body.store_name) || '27beauty'),
    setSetting(c.env, 'store.tagline', str(body.store_tagline)),
    setSetting(c.env, 'store.email', str(body.store_email)),
    setSetting(c.env, 'store.phone', str(body.store_phone)),
    setSetting(c.env, 'store.address', str(body.store_address)),
    setSetting(c.env, 'legal.trading_name', str(body.legal_trading_name)),
    setSetting(c.env, 'legal.company_name', str(body.legal_company_name)),
    setSetting(c.env, 'legal.company_number', str(body.legal_company_number)),
    setSetting(c.env, 'legal.registered_address', str(body.legal_registered_address)),
    setSetting(c.env, 'legal.vat_number', str(body.legal_vat_number)),
    setSetting(c.env, 'shipping.flat_pence', Math.round(asNumber(body.shipping_flat, 3.49) * 100)),
    setSetting(c.env, 'shipping.free_threshold_pence', Math.round(asNumber(body.shipping_free, 0) * 100)),
    setSetting(c.env, 'checkout.enabled', body.checkout_enabled === '1'),
    setSetting(c.env, 'ebay.sync_enabled', body.ebay_sync_enabled === '1'),
    setSetting(c.env, 'ebay.auto_publish', body.ebay_auto_publish === '1'),
    setSetting(c.env, 'coupon.default_percent', Math.min(100, Math.max(0, asNumber(body.coupon_default_percent, 10)))),
    setSetting(c.env, 'parcel2go.enabled', body.parcel2go_enabled === '1'),
    setSetting(c.env, 'parcel2go.default_weight_kg', Math.max(0.1, asNumber(body.p2g_weight, 1))),
    setSetting(c.env, 'parcel2go.default_length_cm', Math.max(1, asNumber(body.p2g_length, 30))),
    setSetting(c.env, 'parcel2go.default_width_cm', Math.max(1, asNumber(body.p2g_width, 20))),
    setSetting(c.env, 'parcel2go.default_height_cm', Math.max(1, asNumber(body.p2g_height, 5))),
  ]);
  if (priceTiers.skipped) {
    return c.redirect(
      '/admin/settings?err=' +
        encodeURIComponent(
          `Settings saved, but ${priceTiers.skipped} price band${priceTiers.skipped === 1 ? ' was' : 's were'} left out: each needs a price and an amount off (smaller than that price) or a percentage between 0 and 100.`,
        ),
      303,
    );
  }
  return c.redirect('/admin/settings?msg=' + encodeURIComponent('Settings saved.'), 303);
});

/** Image storage budget: save the cap, or recount actual usage from R2. */
settings.post('/media', async (c) => {
  const body = await c.req.parseBody();
  if (!verifyCsrf(c, typeof body._csrf === 'string' ? body._csrf : undefined)) {
    return c.redirect('/admin/settings?err=' + encodeURIComponent('Your session expired — please try again.'), 303);
  }

  if (body.action === 'recount') {
    const usage = await recalculateUsage(c.env);
    return c.redirect(
      '/admin/settings?msg=' +
        encodeURIComponent(
          `Recounted: ${formatBytes(usage.bytesUsed)} across ${usage.objectCount} image${
            usage.objectCount === 1 ? '' : 's'
          }.`,
        ),
      303,
    );
  }

  // Never past the free 10 GB, so the limit itself can't start a bill.
  const maxMb = FREE_STORAGE_BYTES / 1000 ** 2;
  const mb = clampInt(body.media_budget_mb, 10, maxMb, maxMb);
  await setSetting(c.env, 'media.max_bytes', Math.min(mb * 1000 ** 2, FREE_STORAGE_BYTES));
  return c.redirect(
    '/admin/settings?msg=' + encodeURIComponent(`Image storage limit set to ${formatBytes(Math.min(mb * 1000 ** 2, FREE_STORAGE_BYTES))}.`),
    303,
  );
});

settings.post('/ebay-accounts', async (c) => {
  const body = await c.req.parseBody();
  if (!verifyCsrf(c, typeof body._csrf === 'string' ? body._csrf : undefined)) {
    return c.redirect('/admin/settings?err=' + encodeURIComponent('Your session expired — please try again.'), 303);
  }
  const label = str(body.label).trim();
  if (!label) return c.redirect('/admin/settings?err=' + encodeURIComponent('Label is required.'), 303);
  await c.env.DB.prepare('INSERT INTO ebay_accounts (label, seller_username, mode) VALUES (?, ?, ?)')
    .bind(label, str(body.seller_username).trim() || null, str(body.mode) === 'sell' ? 'sell' : 'browse')
    .run();
  return c.redirect('/admin/settings?msg=' + encodeURIComponent('Account added.'), 303);
});

settings.post('/ebay-accounts/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.parseBody();
  if (!verifyCsrf(c, typeof body._csrf === 'string' ? body._csrf : undefined)) {
    return c.redirect('/admin/settings?err=' + encodeURIComponent('Your session expired — please try again.'), 303);
  }
  await c.env.DB.prepare(
    `UPDATE ebay_accounts SET label = ?, seller_username = ?, mode = ?, markup_percent = ?, auto_publish = ?, active = ? WHERE id = ?`,
  )
    .bind(
      str(body.label).trim() || 'Account',
      str(body.seller_username).trim() || null,
      str(body.mode) === 'sell' ? 'sell' : 'browse',
      asNumber(body.markup_percent, 0),
      body.auto_publish === '1' ? 1 : 0,
      body.active === '1' ? 1 : 0,
      id,
    )
    .run();
  return c.redirect('/admin/settings?msg=' + encodeURIComponent('Account updated.'), 303);
});

settings.post('/ebay-accounts/:id/delete', async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.parseBody();
  if (!verifyCsrf(c, typeof body._csrf === 'string' ? body._csrf : undefined)) {
    return c.redirect('/admin/settings?err=' + encodeURIComponent('Your session expired — please try again.'), 303);
  }
  await c.env.DB.prepare('DELETE FROM ebay_accounts WHERE id = ?').bind(id).run();
  return c.redirect('/admin/settings?msg=' + encodeURIComponent('Account removed.'), 303);
});

settings.post('/sync', async (c) => {
  const body = await c.req.parseBody();
  if (!verifyCsrf(c, typeof body._csrf === 'string' ? body._csrf : undefined)) {
    return c.redirect('/admin/settings?err=' + encodeURIComponent('Your session expired — please try again.'), 303);
  }
  const result = await runEbaySync(c.env, 'manual');
  const summary = `Sync finished: ${result.created} created, ${result.updated} updated, ${result.ended} ended.`;
  if (result.errors.length) {
    return c.redirect(
      '/admin/settings?err=' + encodeURIComponent(`${summary} Errors: ${result.errors.join('; ')}`),
      303,
    );
  }
  return c.redirect('/admin/settings?msg=' + encodeURIComponent(summary), 303);
});

/* ---------------------------------------------------------------------- */
/* Change password (signed-in user)                                       */
/* ---------------------------------------------------------------------- */

settings.get('/password', async (c) => {
  const admin = getAdmin(c);
  const flash = flashOf(c);
  return c.html(
    <AdminLayout title="Change password" active="settings" admin={admin} msg={flash.msg} err={flash.err}>
      <div class="admin-head">
        <h1>Change password</h1>
        <a class="btn btn-secondary" href="/admin/settings">
          ← Back to settings
        </a>
      </div>
      <form method="post" action="/admin/settings/password" class="admin-panel stack" style="max-width:420px;">
        <CsrfField token={admin.csrf} />
        <div class="field">
          <label for="current">Current password</label>
          <input id="current" name="current" type="password" required autocomplete="current-password" />
        </div>
        <div class="field">
          <label for="password">New password</label>
          <input id="password" name="password" type="password" required minlength={12} autocomplete="new-password" />
          <p class="field-hint">At least 12 characters.</p>
        </div>
        <div class="field">
          <label for="confirm">Confirm new password</label>
          <input id="confirm" name="confirm" type="password" required minlength={12} autocomplete="new-password" />
        </div>
        <button class="btn" type="submit">
          Update password
        </button>
      </form>
    </AdminLayout>,
  );
});

settings.post('/password', async (c) => {
  const admin = getAdmin(c);
  const body = await c.req.parseBody();
  if (!verifyCsrf(c, typeof body._csrf === 'string' ? body._csrf : undefined)) {
    return c.redirect('/admin/settings/password?err=' + encodeURIComponent('Your session expired — please try again.'), 303);
  }
  const current = str(body.current);
  const password = str(body.password);
  const confirm = str(body.confirm);

  const user = await c.env.DB.prepare('SELECT password_hash FROM admin_users WHERE id = ?')
    .bind(admin.userId)
    .first<{ password_hash: string }>();
  const ok = user && (await verifyPassword(current, user.password_hash));
  if (!ok) {
    return c.redirect('/admin/settings/password?err=' + encodeURIComponent('Current password is incorrect.'), 303);
  }
  const error = validateNewPassword(password, confirm);
  if (error) return c.redirect('/admin/settings/password?err=' + encodeURIComponent(error), 303);

  const newHash = await hashPassword(password);
  await c.env.DB.prepare('UPDATE admin_users SET password_hash = ? WHERE id = ?').bind(newHash, admin.userId).run();
  // Changing the password is what someone does when they think a session has
  // been taken, so it has to end every session — including, briefly, this
  // one. A fresh session is issued straight after so the owner is not thrown
  // out of the tab they are standing in.
  const revoked = await revokeSessionsForUser(c.env, admin.userId);
  await createSession(c, { id: admin.userId, email: admin.email, name: admin.name, role: admin.role });
  const elsewhere = Math.max(revoked - 1, 0);
  return c.redirect(
    '/admin/settings/password?msg=' +
      encodeURIComponent(
        elsewhere
          ? `Password updated. ${elsewhere} other signed-in ${elsewhere === 1 ? 'device was' : 'devices were'} signed out.`
          : 'Password updated.',
      ),
    303,
  );
});
