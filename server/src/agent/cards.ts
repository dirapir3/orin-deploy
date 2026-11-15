import type { AgentStore, VaultRow } from './store.js';
import { revealLogin, saveLogin } from './vault.js';

/**
 * Payment cards in the Secure Vault (idea from n8n's Nod, Apache-2.0, https://github.com/n8n-io/nod):
 * the card is kept encrypted like a login, and Orin's browser types its number, expiry and code
 * straight into the page from the server, so the model never sees them. Every use asks the user
 * first (the card's last four digits and the site), and goes in the activity log.
 *
 * Stored as a vault row: domain CARD_DOMAIN, username = name on the card, password = JSON of the
 * number/expiry/code (encrypted), notes = { kind: 'orin-card', last4, brand } (encrypted).
 */

export const CARD_DOMAIN = 'payment-card';
export type CardField = 'number' | 'expiry' | 'exp_month' | 'exp_year' | 'cvc' | 'name' | 'postal';
export const CARD_FIELDS: CardField[] = ['number', 'expiry', 'exp_month', 'exp_year', 'cvc', 'name', 'postal'];

interface CardSecret {
  number: string;
  expMonth: string;
  expYear: string;
  cvc: string;
  postal?: string;
}

export const isCardRow = (r: Pick<VaultRow, 'domain'>) => r.domain === CARD_DOMAIN;

export function luhnOk(num: string): boolean {
  const d = num.replace(/\D/g, '');
  if (d.length < 12 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

export function brandOf(num: string): string {
  const d = num.replace(/\D/g, '');
  if (/^4/.test(d)) return 'Visa';
  if (/^(5[1-5]|2[2-7])/.test(d)) return 'Mastercard';
  if (/^3[47]/.test(d)) return 'Amex';
  if (/^6(011|5)/.test(d)) return 'Discover';
  return 'Card';
}

export function parseExpiry(s: string): { m: string; y: string } | null {
  const m = s.trim().match(/^(\d{1,2})\s*[/-]\s*(\d{2}|\d{4})$/);
  if (!m) return null;
  const mm = Number(m[1]);
  if (mm < 1 || mm > 12) return null;
  const yy = m[2]!.length === 2 ? `20${m[2]}` : m[2]!;
  return { m: String(mm).padStart(2, '0'), y: yy };
}

export function saveCard(store: AgentStore, account: string, v: { label: string; name: string; number: string; expiry: string; cvc: string; postal?: string }) {
  const number = v.number.replace(/\D/g, '');
  if (!luhnOk(number)) throw new Error('That card number does not look right. Check the digits.');
  const exp = parseExpiry(v.expiry);
  if (!exp) throw new Error('Write the expiry as MM/YY.');
  const cvc = v.cvc.replace(/\D/g, '');
  if (cvc.length < 3 || cvc.length > 4) throw new Error('The security code has 3 or 4 digits.');
  const secret: CardSecret = { number, expMonth: exp.m, expYear: exp.y, cvc, ...(v.postal?.trim() ? { postal: v.postal.trim().slice(0, 12) } : {}) };
  const label = v.label.trim().slice(0, 60) || `${brandOf(number)} ${number.slice(-4)}`;
  return saveLogin(store, account, {
    name: label,
    domain: CARD_DOMAIN,
    username: v.name.trim().slice(0, 80),
    password: JSON.stringify(secret),
    notes: JSON.stringify({ kind: 'orin-card', last4: number.slice(-4), brand: brandOf(number), exp: `${exp.m}/${exp.y.slice(2)}` }),
  });
}

export interface CardPublic {
  id: string;
  label: string;
  name: string;
  brand: string;
  last4: string;
  exp: string;
  updatedAt: number;
}

function secretOf(r: VaultRow): CardSecret | null {
  try {
    const j = JSON.parse(revealLogin(r).password) as CardSecret;
    return j && typeof j.number === 'string' ? j : null;
  } catch {
    return null;
  }
}

export function cardPublic(r: VaultRow): CardPublic | null {
  const s = secretOf(r);
  if (!s) return null;
  return { id: r.id, label: r.name, name: revealLogin(r).username, brand: brandOf(s.number), last4: s.number.slice(-4), exp: `${s.expMonth}/${s.expYear.slice(2)}`, updatedAt: r.updatedAt };
}

export function listCards(store: AgentStore, account: string): CardPublic[] {
  return store
    .listVault(account)
    .filter(isCardRow)
    .map(cardPublic)
    .filter((c): c is CardPublic => !!c);
}

/** Server-side only: one value of the card to type into a page. Never return this to the model or the API. */
export function cardValue(r: VaultRow, field: CardField): string {
  const s = secretOf(r);
  if (!s) return '';
  switch (field) {
    case 'number':
      return s.number;
    case 'expiry':
      return `${s.expMonth}/${s.expYear.slice(2)}`;
    case 'exp_month':
      return s.expMonth;
    case 'exp_year':
      return s.expYear;
    case 'cvc':
      return s.cvc;
    case 'name':
      return revealLogin(r).username;
    case 'postal':
      return s.postal ?? '';
  }
}

/** Find a saved card by its label, its last four digits, or the only one there is. */
export function findCard(store: AgentStore, account: string, ref: string): VaultRow | null {
  const cards = store.listVault(account).filter(isCardRow);
  const q = ref.trim().toLowerCase();
  return cards.find((c) => c.name.toLowerCase() === q) ?? cards.find((c) => (secretOf(c)?.number ?? '').endsWith(q.replace(/\D/g, '')) && q.replace(/\D/g, '').length === 4) ?? (cards.length === 1 && (!q || q === 'card' || q === 'default') ? cards[0]! : null);
}
