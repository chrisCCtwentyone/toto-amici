// Mattoni "alla Python" per il costruttore dello snapshot (porting di statistiche.py): arrotondamento, somma esatta,
// repr() delle stringhe, confronto per code point, date. Nessun I/O. Qui dentro si replica Python anche dove JS fa
// diversamente: chi usa queste funzioni non deve ricordarsene.
import { SPAZI, pyStr, strip as stripLento } from "../../calcolo";

export type Cella = string | number | boolean | null | undefined;

/** Un dizionario riga-di-foglio (colonna -> valore), con l'ordine di inserimento di un dict Python. */
export type RigaDict = Map<string, Cella>;

// --- stringhe ---

const eSpazio = (c: number): boolean =>
  (c >= 9 && c <= 13) || (c >= 0x1c && c <= 0x20) || c === 0x85 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a)
  || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000;

/** str.strip() di Python: scorciatoia per il caso comune (nessuno spazio ai bordi), poi quella vera di calcolo.ts. */
export function strip(s: string): string {
  const n = s.length;
  if (n === 0) return s;
  if (!eSpazio(s.charCodeAt(0)) && !eSpazio(s.charCodeAt(n - 1))) return s;
  return stripLento(s);
}

const RE_SPAZI = new RegExp(`[${SPAZI}]+`);

/** str.split() senza argomenti: spezza sugli spazi e scarta i pezzi vuoti. */
export function dividiSuSpazi(s: string): string[] {
  const t = strip(s);
  return t === "" ? [] : t.split(RE_SPAZI);
}

/** str(v if v is not None else ""). */
export const testoDi = (v: unknown): string => (v === null || v === undefined ? "" : pyStr(v));

/** _vuota: la cella e' vuota (o solo spazi). */
export const vuota = (v: unknown): boolean => strip(testoDi(v)) === "";

/** list(riga) + [""] * (n - len(riga)). */
export function riempi(riga: readonly Cella[], n: number): Cella[] {
  const r = [...riga];
  while (r.length < n) r.push("");
  return r;
}

/** Ordine delle stringhe di Python: per code point, non per unita' UTF-16. */
export function cmpStr(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return fix(x) - fix(y);
  }
  return a.length - b.length;
}
const fix = (c: number): number => (c >= 0xe000 ? c - 0x800 : c >= 0xd800 ? c + 0x2000 : c);

export const cmpNum = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0);

const RE_NON_STAMPABILE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;
const esadecimale = (n: number, cifre: number): string => n.toString(16).padStart(cifre, "0");

/** repr() di una stringa Python: apici scelti come lui, escape di backslash, \n \r \t e caratteri non stampabili. */
export function pyRepr(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = q;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === q || ch === "\\") out += "\\" + ch;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c < 0x20 || c === 0x7f) out += "\\x" + esadecimale(c, 2);
    else if (c > 0x7f && RE_NON_STAMPABILE.test(ch)) {
      out += c <= 0xff ? "\\x" + esadecimale(c, 2) : c <= 0xffff ? "\\u" + esadecimale(c, 4) : "\\U" + esadecimale(c, 8);
    } else out += ch;
  }
  return out + q;
}

/** int(v) di Python per i valori che arrivano dal JSON di Football-Data; ogni valore non convertibile solleva. */
export function pyInt(v: unknown): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new TypeError("int() su un non-numero");
    return Math.trunc(v);
  }
  if (typeof v === "string") {
    const t = strip(v);
    if (!/^[+-]?[0-9]+(?:_[0-9]+)*$/.test(t)) throw new RangeError(`int() non valido: ${v}`);
    return Number(t.replaceAll("_", ""));
  }
  throw new TypeError("int() su un tipo non numerico");
}

// --- numeri ---

/** round(x, n) di Python: pareggi esatti verso il pari (toFixed li porta in alto), segno dello zero conservato. */
export function pyRound(x: number, n: number): number {
  if (!Number.isFinite(x) || x === 0) return x;
  const a = Math.abs(x);
  if (a >= 1e21) return x;
  const su = a.toFixed(n);
  let risultato = su;
  // Un pareggio esatto richiede 2*a*10^n intero e dispari: filtro economico, poi prova esatta sulle cifre vere.
  const y = a * 10 ** n * 2;
  if (y < 2 ** 50 && Math.abs(y - Math.round(y)) < 1e-6 && Math.round(y) % 2 === 1) {
    const d = a.toFixed(100);
    const punto = d.indexOf(".");
    if (/^50*$/.test(d.slice(punto + 1 + n))) {
      const giu = n === 0 ? d.slice(0, punto) : d.slice(0, punto + 1 + n);
      if (Number(giu.at(-1)) % 2 === 0) risultato = giu;
    }
  }
  const v = Number(risultato);
  return x < 0 ? -v : v;
}

/** math.fsum: somma esatta (partials di Shewchuk, come CPython), arrotondata una volta sola. */
export function fsum(valori: Iterable<number>): number {
  const p: number[] = [];
  for (let x of valori) {
    let i = 0;
    for (let y of p) {
      if (Math.abs(x) < Math.abs(y)) [x, y] = [y, x];
      const hi = x + y;
      const lo = y - (hi - x);
      if (lo !== 0) p[i++] = lo;
      x = hi;
    }
    p.length = i;
    p.push(x);
  }
  let n = p.length;
  let hi = 0;
  if (n > 0) {
    hi = p[--n]!;
    let lo = 0;
    while (n > 0) {
      const x = hi;
      const y = p[--n]!;
      hi = x + y;
      lo = y - (hi - x);
      if (lo !== 0) break;
    }
    // Arrotondamento al pari anche attraverso piu' parziali.
    if (n > 0 && ((lo < 0 && p[n - 1]! < 0) || (lo > 0 && p[n - 1]! > 0))) {
      const y = lo * 2;
      const x = hi + y;
      if (y === x - hi) hi = x;
    }
  }
  return hi;
}

/** repr() di un float Python: "800.0", "-0.0", "1e-05", "1e+16". */
export function reprFloat(x: number): string {
  if (Object.is(x, -0)) return "-0.0";
  const a = Math.abs(x);
  if (Number.isInteger(x) && a < 1e16) return x.toFixed(1);
  if (a >= 1e16 || a < 1e-4) {
    const [mantissa, esp] = x.toExponential().split("e") as [string, string];
    return `${mantissa}e${esp[0]}${esp.slice(1).padStart(2, "0")}`;
  }
  return String(x);
}

// --- date (millisecondi UTC; null = "nessun orario") ---

/** _iso_utc: "2026-08-23T18:45:00Z". */
export const isoUtc = (ms: number): string => new Date(ms).toISOString().slice(0, 19) + "Z";

const RE_ORARIO = /^(\d{4})-(\d{1,2})-(\d{1,2})T(\d{1,2}):(\d{1,2}):(\d{1,2})Z$/i;

/** leggi_orario_utc: "2026-08-23T18:45:00Z" (formato Football-Data) -> millisecondi UTC, altrimenti null. */
export function leggiOrarioUtc(valore: unknown): number | null {
  const m = RE_ORARIO.exec(pyStr(valore));
  if (!m) return null;
  const [anno, mese, giorno, ore, minuti, secondi] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  if (mese < 1 || mese > 12 || giorno < 1 || ore > 23 || minuti > 59 || secondi > 59) return null;
  const ms = Date.UTC(anno, mese - 1, giorno, ore, minuti, secondi);
  // Il 31 giugno non esiste (Date lo sposterebbe al 1 luglio, datetime solleva) e gli anni 0-99 Date li legge come 19xx.
  const d = new Date(ms);
  return d.getUTCDate() === giorno && d.getUTCFullYear() === anno ? ms : null;
}

// --- verita' e dizionari ---

/** Verita' alla Python: vuoti, zero, None, liste e dizionari vuoti sono falsi. */
export function pyVero(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === "object") return Object.keys(v).length > 0;
  return Boolean(v);
}

export const eDizionario = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** d[chiave] di Python: solleva se d non e' un dizionario o la chiave manca (TypeError/KeyError). */
export function richiedi(d: unknown, chiave: string): unknown {
  if (!eDizionario(d) || !Object.hasOwn(d, chiave)) throw new TypeError(`chiave mancante: ${chiave}`);
  return d[chiave];
}
