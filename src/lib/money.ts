/** All prices are integer pence; formatting happens only at the edges. */

export function formatPence(pence: number, currency = 'GBP'): string {
  const amount = (pence || 0) / 100;
  return new Intl.NumberFormat('en-GB', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
  }).format(amount);
}

/** "12.99" for prefilling number inputs in the admin panel. */
export function penceToInput(pence: number | null | undefined): string {
  if (pence === null || pence === undefined) return '';
  return (pence / 100).toFixed(2);
}

export function applyMarkup(pence: number, markupPercent: number): number {
  if (!markupPercent) return pence;
  return Math.round(pence * (1 + markupPercent / 100));
}

/**
 * A band of eBay prices and how much less the website charges for them.
 * `underPence: null` is the catch-all for everything above the last band.
 * A band takes off either a set amount (`offPence`) or, when `offPercent` is
 * set, a percentage of the price. Bands saved before percentages existed only
 * have `offPence` and keep working unchanged.
 */
export interface PriceTier {
  underPence: number | null;
  offPence: number;
  offPercent?: number;
}

/** A valid percentage off: more than 0 and less than 100, to two decimals. */
function cleanPercent(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Math.round(Number(v) * 100) / 100;
  return Number.isFinite(n) && n > 0 && n < 100 ? n : null;
}

/**
 * Cleans tiers read from settings: drops malformed or zero rows, keeps at
 * most one catch-all, and sorts by threshold (catch-all last) so the first
 * matching band wins.
 */
export function normalisePriceTiers(raw: unknown): PriceTier[] {
  if (!Array.isArray(raw)) return [];
  const tiers: PriceTier[] = [];
  let catchAll: PriceTier | null = null;
  for (const t of raw) {
    if (!t || typeof t !== 'object') continue;
    const percent = cleanPercent((t as PriceTier).offPercent);
    const off = percent !== null ? 0 : Math.round(Number((t as PriceTier).offPence));
    const under = (t as PriceTier).underPence;
    if (percent === null && (!Number.isFinite(off) || off <= 0)) continue;
    const tier: PriceTier = percent !== null ? { underPence: null, offPence: 0, offPercent: percent } : { underPence: null, offPence: off };
    if (under === null || under === undefined) {
      catchAll ??= tier;
    } else if (Number.isFinite(Number(under)) && Number(under) > 0) {
      tiers.push({ ...tier, underPence: Math.round(Number(under)) });
    }
  }
  tiers.sort((a, b) => (a.underPence as number) - (b.underPence as number));
  return catchAll ? [...tiers, catchAll] : tiers;
}

/**
 * Pence to take off: the first band the eBay price is under, or the catch-all.
 * A percentage band takes its percentage of `basePence` (the price being
 * discounted, which is the eBay price unless a markup was added).
 */
export function tierDiscountPence(ebayPence: number, tiers: PriceTier[], basePence: number = ebayPence): number {
  const tier = tiers.find((t) => t.underPence === null || ebayPence < t.underPence);
  if (!tier) return 0;
  if (tier.offPercent) return Math.round((basePence * tier.offPercent) / 100);
  return tier.offPence;
}

/**
 * What the website charges for an eBay listing: the account's markup %, then
 * the amount or percentage off for the eBay price's band. Never below 1p, so
 * a band set too generously can't make an item free.
 */
export function websitePriceFromEbay(ebayPence: number, markupPercent: number, tiers: PriceTier[]): number {
  const marked = applyMarkup(ebayPence, markupPercent);
  return Math.max(1, marked - tierDiscountPence(ebayPence, tiers, marked));
}

/** Percentage saved vs the compare-at price, or null when there is no saving. */
export function discountPercent(pricePence: number, compareAtPence: number | null): number | null {
  if (!compareAtPence || compareAtPence <= pricePence) return null;
  return Math.round(((compareAtPence - pricePence) / compareAtPence) * 100);
}
