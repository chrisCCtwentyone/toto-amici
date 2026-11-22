import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { azzeraCacheToken, firmaJwt, leggiAmbiente, leggiFogliCalcolo, leggiSheetIdGiocate, ottieniToken, richiediConRetry,
  SCOPE_SOLA_LETTURA, type Credenziali } from "./sheets";

// Chiavi generate al volo: nel repo (pubblico) non c'e' nessuna chiave, vera o finta.
let coppia: CryptoKeyPair;
let cred: Credenziali;
let ambiente: { GOOGLE_SERVICE_ACCOUNT: string; SPREADSHEET_ID: string };

const base64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));
const dalBase64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const senzaAttesa = async () => {};

beforeAll(async () => {
  coppia = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", coppia.privateKey) as ArrayBuffer;
  const pem = `-----BEGIN PRIVATE KEY-----\n${base64(pkcs8).match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
  cred = { client_email: "bot@progetto.iam.gserviceaccount.com", private_key: pem };
  ambiente = { GOOGLE_SERVICE_ACCOUNT: JSON.stringify(cred), SPREADSHEET_ID: "foglio123" };
});

beforeEach(azzeraCacheToken);

/** fetch finto: risponde in sequenza (una Response o un errore di rete per chiamata) e registra le chiamate. */
function fetchFinto(...risposte: (Response | Error | ((url: string) => Response))[]) {
  const chiamate: { url: string; init?: RequestInit }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    chiamate.push({ url, init });
    const r = risposte[Math.min(chiamate.length - 1, risposte.length - 1)]!;
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r(url) : r.clone();
  }) as unknown as typeof fetch;
  return { f, chiamate };
}
const json = (corpo: unknown, status = 200) => new Response(JSON.stringify(corpo), { status });
const tokenOk = (expires_in = 3600) => json({ access_token: "tok-segreto", expires_in });

describe("leggiAmbiente", () => {
  it("accetta credenziali complete", () => {
    expect(leggiAmbiente(ambiente).idFoglio).toBe("foglio123");
  });
  it("campi mancanti: errore chiaro, senza il contenuto del segreto", () => {
    expect(() => leggiAmbiente({ ...ambiente, SPREADSHEET_ID: "" })).toThrow(/SPREADSHEET_ID mancante/);
    expect(() => leggiAmbiente({ SPREADSHEET_ID: "x" })).toThrow(/GOOGLE_SERVICE_ACCOUNT mancante/);
    expect(() => leggiAmbiente({ SPREADSHEET_ID: "x", GOOGLE_SERVICE_ACCOUNT: "{non json PRIVATO" })).toThrow(/non e' un JSON/);
    expect(() => leggiAmbiente({ SPREADSHEET_ID: "x", GOOGLE_SERVICE_ACCOUNT: JSON.stringify({ client_email: "a@b" }) })).toThrow(/manca private_key/);
    try {
      leggiAmbiente({ SPREADSHEET_ID: "x", GOOGLE_SERVICE_ACCOUNT: "{non json PRIVATO" });
    } catch (e) {
      expect(String(e)).not.toContain("PRIVATO");
    }
  });
});

describe("firmaJwt", () => {
  it("header e claim giusti, firma valida con la chiave pubblica", async () => {
    const jwt = await firmaJwt(cred, 1_700_000_000);
    const [h, c, f] = jwt.split(".") as [string, string, string];
    const dec = (s: string) => JSON.parse(new TextDecoder().decode(dalBase64url(s)));
    expect(dec(h)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(dec(c)).toEqual({
      iss: cred.client_email, scope: SCOPE_SOLA_LETTURA, aud: "https://oauth2.googleapis.com/token", iat: 1_700_000_000, exp: 1_700_003_600,
    });
    expect(dec(c).scope).toBe("https://www.googleapis.com/auth/spreadsheets.readonly");
    const valida = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", coppia.publicKey, dalBase64url(f), new TextEncoder().encode(`${h}.${c}`));
    expect(valida).toBe(true);
    expect(jwt).not.toMatch(/[+/=]/);
  });
  it("chiave illeggibile: errore chiaro senza la chiave", async () => {
    await expect(firmaJwt({ ...cred, private_key: "NON-UNA-CHIAVE" }, 1)).rejects.toThrow(/private_key.*non leggibile/);
    await expect(firmaJwt({ ...cred, private_key: "NON-UNA-CHIAVE" }, 1)).rejects.not.toThrow(/NON-UNA-CHIAVE/);
  });
});

describe("ottieniToken", () => {
  it("scambia il JWT e usa la cache fino a scadenza meno 60 s", async () => {
    const { f, chiamate } = fetchFinto(tokenOk(3600));
    const t0 = 1_700_000_000_000;
    expect(await ottieniToken(cred, f, t0, senzaAttesa)).toBe("tok-segreto");
    expect(await ottieniToken(cred, f, t0 + 3_539_000, senzaAttesa)).toBe("tok-segreto"); // 3539 s: ancora valido
    expect(chiamate).toHaveLength(1);
    const corpo = new URLSearchParams(String(chiamate[0]!.init!.body));
    expect(corpo.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(corpo.get("assertion")!.split(".")).toHaveLength(3);
    await ottieniToken(cred, f, t0 + 3_541_000, senzaAttesa); // dentro il margine: se ne chiede uno nuovo
    expect(chiamate).toHaveLength(2);
  });
  it("risposta senza access_token: errore", async () => {
    await expect(ottieniToken(cred, fetchFinto(json({}) ).f, 1, senzaAttesa)).rejects.toThrow(/access_token/);
  });
});

describe("richiediConRetry", () => {
  it("ritenta 5xx, 408 e 429 e poi riesce", async () => {
    for (const status of [500, 503, 408, 429]) {
      const { f, chiamate } = fetchFinto(json({}, status), json({}, status), json({ ok: 1 }));
      const r = await richiediConRetry("prova", "https://x", {}, f, senzaAttesa);
      expect(await r.json()).toEqual({ ok: 1 });
      expect(chiamate).toHaveLength(3);
    }
  });
  it("ritenta la rete caduta, e dopo 4 tentativi in tutto si arrende", async () => {
    const { f, chiamate } = fetchFinto(new TypeError("fetch failed https://segreto.example"));
    await expect(richiediConRetry("prova", "https://x", {}, f, senzaAttesa)).rejects.toThrow(/rete non raggiungibile dopo 4 tentativi/);
    expect(chiamate).toHaveLength(4);
    await expect(richiediConRetry("prova", "https://x", {}, f, senzaAttesa)).rejects.not.toThrow(/segreto\.example/);
  });
  it("l'attesa cresce a ogni ripetizione", async () => {
    const attese: number[] = [];
    const { f } = fetchFinto(json({}, 500));
    await richiediConRetry("prova", "https://x", {}, f, async (ms) => { attese.push(ms); }).catch(() => {});
    expect(attese).toHaveLength(3);
    expect(attese[1]!).toBeGreaterThan(attese[0]!);
    expect(attese[2]!).toBeGreaterThan(attese[1]!);
  });
  it("400 e 403 non si ritentano, con il messaggio di Google", async () => {
    for (const status of [400, 401, 403, 404]) {
      const { f, chiamate } = fetchFinto(json({ error: { message: "Permission denied" } }, status));
      await expect(richiediConRetry("prova", "https://x", {}, f, senzaAttesa)).rejects.toThrow(new RegExp(`HTTP ${status} \\(Permission denied\\)`));
      expect(chiamate).toHaveLength(1);
    }
  });
});

describe("leggiFogliCalcolo", () => {
  const risposta = (valueRanges: unknown) => json({ spreadsheetId: "foglio123", valueRanges });

  it("una sola batchGet con i range del bot, token Bearer, values assente = null", async () => {
    const { f, chiamate } = fetchFinto(tokenOk(), risposta([
      { range: "Giocate!A1:I3", values: [["Giornata", "Giocatore"], ["Giornata 1", "PAOLO", "", "", "1", "1,50"]] },
      { range: "Classifica!A1:Z1000", values: [["Giocatore", "Punti Totali"]] },
      { range: "Cassa!A1:D1000" },
      { range: "Stato!A1:B1000", values: [["risultati_manuali", "{}"]] },
    ]));
    const r = await leggiFogliCalcolo(ambiente, f, senzaAttesa);
    expect(r.righeGiocate).toEqual([["Giornata", "Giocatore"], ["Giornata 1", "PAOLO", "", "", "1", "1,50"]]);
    expect(r.righeClassifica).toEqual([["Giocatore", "Punti Totali"]]);
    expect(r.righeCassa).toBeNull();
    expect(r.righeStato).toEqual([["risultati_manuali", "{}"]]);
    expect(chiamate).toHaveLength(2); // token + una sola batchGet
    const url = new URL(chiamate[1]!.url);
    expect(url.pathname).toBe("/v4/spreadsheets/foglio123/values:batchGet");
    expect(url.searchParams.getAll("ranges")).toEqual(["Giocate!A:I", "Classifica", "Cassa!A:D", "Stato!A:B"]);
    expect(url.searchParams.has("valueRenderOption")).toBe(false); // FORMATTED_VALUE, come il bot
    expect((chiamate[1]!.init!.headers as Record<string, string>).Authorization).toBe("Bearer tok-segreto");
    expect(chiamate[1]!.init!.method).toBeUndefined(); // GET: nessuna scrittura
  });
  it("la richiesta di token chiede solo la sola lettura", async () => {
    const { f, chiamate } = fetchFinto(tokenOk(), risposta([{}, {}, {}, {}]));
    await leggiFogliCalcolo(ambiente, f, senzaAttesa);
    const assertion = new URLSearchParams(String(chiamate[0]!.init!.body)).get("assertion")!;
    const claim = JSON.parse(new TextDecoder().decode(dalBase64url(assertion.split(".")[1]!)));
    expect(claim.scope).toBe(SCOPE_SOLA_LETTURA);
  });
  it("429 sulla lettura: ritenta e riesce; il token resta in cache", async () => {
    const { f, chiamate } = fetchFinto(tokenOk(), json({}, 429), risposta([{}, {}, {}, {}]));
    const r = await leggiFogliCalcolo(ambiente, f, senzaAttesa);
    expect(r.righeGiocate).toBeNull();
    expect(chiamate).toHaveLength(3);
    await leggiFogliCalcolo(ambiente, fetchFinto(risposta([{}, {}, {}, {}])).f, senzaAttesa); // nessuna nuova richiesta di token
  });
  it("403: errore subito, senza token nel messaggio", async () => {
    const { f, chiamate } = fetchFinto(tokenOk(), json({ error: { message: "The caller does not have permission" } }, 403));
    const errore = await leggiFogliCalcolo(ambiente, f, senzaAttesa).catch((e) => String(e));
    expect(errore).toMatch(/HTTP 403 \(The caller does not have permission\)/);
    expect(errore).not.toContain("tok-segreto");
    expect(chiamate).toHaveLength(2);
  });
  it("risposta senza i 4 valueRanges: errore", async () => {
    await expect(leggiFogliCalcolo(ambiente, fetchFinto(tokenOk(), risposta([{}])).f, senzaAttesa)).rejects.toThrow(/valueRanges/);
  });
  it("credenziali incomplete: errore prima di qualunque richiesta", async () => {
    const { f, chiamate } = fetchFinto(tokenOk());
    await expect(leggiFogliCalcolo({ SPREADSHEET_ID: "x" }, f, senzaAttesa)).rejects.toThrow(/GOOGLE_SERVICE_ACCOUNT mancante/);
    expect(chiamate).toHaveLength(0);
  });
});

describe("robustezza", () => {
  it("ogni tentativo ha un segnale di timeout suo", async () => {
    const segnali: (AbortSignal | null | undefined)[] = [];
    const f = (async (_u: string, init?: RequestInit) => { segnali.push(init?.signal); return json({}, 503); }) as unknown as typeof fetch;
    await richiediConRetry("prova", "https://x", {}, f, senzaAttesa).catch(() => {});
    expect(segnali).toHaveLength(4);
    expect(segnali.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(new Set(segnali).size).toBe(4);
  });
  it("un timeout e' un errore di rete ritentabile", async () => {
    const { f, chiamate } = fetchFinto(new DOMException("timeout", "TimeoutError"), json({ ok: 1 }));
    await richiediConRetry("prova", "https://x", {}, f, senzaAttesa);
    expect(chiamate).toHaveLength(2);
  });
  it("401: cache azzerata e UNA nuova prova con token nuovo", async () => {
    let n = 0;
    const { f, chiamate } = fetchFinto(
      () => json({ access_token: `t${++n}`, expires_in: 3600 }), json({ error: { message: "Invalid token" } }, 401),
      () => json({ access_token: `t${++n}`, expires_in: 3600 }), json({ valueRanges: [{}, {}, {}, {}] }));
    const r = await leggiFogliCalcolo(ambiente, f, senzaAttesa);
    expect(r.righeGiocate).toBeNull();
    expect(chiamate).toHaveLength(4);
    expect((chiamate[3]!.init!.headers as Record<string, string>).Authorization).toBe("Bearer t2");
  });
  it("401 anche col token nuovo: errore, niente giri infiniti", async () => {
    const { f, chiamate } = fetchFinto((u) => (u.includes("oauth2") ? tokenOk() : json({}, 401)));
    await expect(leggiFogliCalcolo(ambiente, f, senzaAttesa)).rejects.toThrow(/HTTP 401/);
    expect(chiamate).toHaveLength(4); // token, 401, token nuovo, 401
  });
  it("richieste concorrenti a cache vuota firmano e scambiano una volta sola", async () => {
    const { f, chiamate } = fetchFinto(tokenOk());
    const t = await Promise.all([1, 2, 3].map(() => ottieniToken(cred, f, 1_700_000_000_000, senzaAttesa)));
    expect(t).toEqual(["tok-segreto", "tok-segreto", "tok-segreto"]);
    expect(chiamate).toHaveLength(1);
  });
  it("access_token non stringa: errore chiaro", async () => {
    await expect(ottieniToken(cred, fetchFinto(json({ access_token: 42 })).f, 1, senzaAttesa)).rejects.toThrow(/access_token valido/);
  });
  it("values non matrice: errore chiaro; assente resta null", async () => {
    for (const cattivo of ["testo", [1, 2], { a: 1 }]) {
      azzeraCacheToken();
      const { f } = fetchFinto(tokenOk(), json({ valueRanges: [{ values: cattivo }, {}, {}, {}] }));
      await expect(leggiFogliCalcolo(ambiente, f, senzaAttesa)).rejects.toThrow(/non e' una matrice/);
    }
  });
  it("titolo foglio non stringa non fa crollare la ricerca", async () => {
    const { f } = fetchFinto(tokenOk(), json({ sheets: [{ properties: { title: 5, sheetId: 1 } }, { properties: { title: "Giocate", sheetId: 9 } }] }));
    expect(await leggiSheetIdGiocate(ambiente, f, senzaAttesa)).toBe(9);
  });
});

describe("leggiSheetIdGiocate", () => {
  it("trova Giocate senza badare alle maiuscole, chiedendo solo titolo e id", async () => {
    const { f, chiamate } = fetchFinto(tokenOk(), json({ sheets: [
      { properties: { title: "Classifica", sheetId: 5 } }, { properties: { title: "giocate", sheetId: 1234 } }] }));
    expect(await leggiSheetIdGiocate(ambiente, f, senzaAttesa)).toBe(1234);
    expect(new URL(chiamate[1]!.url).searchParams.get("fields")).toBe("sheets.properties(title,sheetId)");
  });
  it("foglio assente: errore", async () => {
    await expect(leggiSheetIdGiocate(ambiente, fetchFinto(tokenOk(), json({ sheets: [] })).f, senzaAttesa)).rejects.toThrow(/Giocate non trovato/);
  });
});
