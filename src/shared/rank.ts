/**
 * Fractional indexing: a card's place in a column is a string, and there is always
 * another string between any two. Moving a card rewrites that card only.
 *
 * Two people dropping a card into the same gap would pick the same string, so a few
 * random digits go on the end. Ties that survive are broken by id when sorting.
 */
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = DIGITS.length;

function middle(a: string, b: string | null): string {
  let prefix = "";
  for (let i = 0; ; i++) {
    const low = i < a.length ? DIGITS.indexOf(a[i]!) : 0;
    const high = b !== null && i < b.length ? DIGITS.indexOf(b[i]!) : BASE;
    if (low === high) {
      prefix += DIGITS[low];
      continue;
    }
    if (high - low > 1) return prefix + DIGITS[(low + high) >> 1];
    // Neighbouring digits: keep the low one and look for room further along.
    prefix += DIGITS[low];
    b = null;
  }
}

const WIDTH = 6;
const read = (rank: string) => [...rank.slice(0, WIDTH).padEnd(WIDTH, "0")].reduce((n, digit) => n * BASE + DIGITS.indexOf(digit), 0);
function write(n: number): string {
  let out = "";
  for (let i = 0; i < WIDTH; i++, n = Math.floor(n / BASE)) out = DIGITS[n % BASE] + out;
  return out;
}

export function rankBetween(before: string | null, after: string | null, random: () => number = Math.random): string {
  if (before !== null && after !== null && before >= after) after = null;
  if (before === null || after === null) {
    // Past either end there is no gap to halve. Halving anyway would add a character for
    // every few cards, and adding at the end is what people do most. Count instead.
    const step = 1 + Math.floor(random() * 2000);
    const from = before !== null ? read(before) + step : after !== null ? read(after) - step : read("V") + step;
    const rank = write(from).replace(/0$/, "1");
    if (from > 0 && from < BASE ** WIDTH && (before === null || rank > before) && (after === null || rank < after)) return rank;
  }
  let rank = middle(before ?? "", after);
  for (let i = 0; i < 2; i++) rank += DIGITS[Math.floor(random() * BASE)];
  // A trailing zero would leave no room below it.
  return rank + DIGITS[1 + Math.floor(random() * (BASE - 1))];
}

export const isRank = (value: unknown): value is string => typeof value === "string" && /^[0-9A-Za-z]{1,200}$/.test(value) && !value.endsWith("0");
