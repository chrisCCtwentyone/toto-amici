import { describe, expect, it } from "vitest";
import { inoltraAlBot } from "./admin";
import { URL_BOT } from "./sveglia";

const CODICE = "Bearer " + "a".repeat(32);
const richiesta = (corpo: string, intestazioni: Record<string, string> = { authorization: CODICE }, metodo = "POST") =>
  new Request("https://toto-amici.example/api/admin/correggi", { method: metodo, headers: intestazioni, body: metodo === "POST" ? corpo : undefined });

describe("inoltraAlBot", () => {
  it("passa corpo e codice al bot e restituisce la sua risposta", async () => {
    const viste: { url: string; init: RequestInit }[] = [];
    const finta = (async (url: string, init: RequestInit) => {
      viste.push({ url, init });
      return new Response(JSON.stringify({ corretta: true, messaggi: ["ok"] }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await inoltraAlBot(richiesta('{"giocatore":"dario"}'), "/api/admin/correggi", finta);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ corretta: true, messaggi: ["ok"] });
    expect(viste[0]!.url).toBe(URL_BOT + "admin/correggi");
    expect((viste[0]!.init.headers as Record<string, string>).authorization).toBe(CODICE);
    expect(viste[0]!.init.body).toBe('{"giocatore":"dario"}');
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("gli errori del bot arrivano alla pagina con il loro testo", async () => {
    const finta = (async () => new Response(JSON.stringify({ errore: "Link non valido" }), { status: 401 })) as unknown as typeof fetch;
    const r = await inoltraAlBot(richiesta("{}"), "/api/admin/chi-sono", finta);
    expect(r.status).toBe(401);
    expect(((await r.json()) as { errore: string }).errore).toBe("Link non valido");
  });

  for (const [nome, intestazioni] of [["senza codice", {}], ["codice corto", { authorization: "Bearer abc" }],
    ["schema sbagliato", { authorization: "Basic " + "a".repeat(32) }], ["caratteri strani", { authorization: "Bearer " + "a".repeat(31) + "!" }]] as const) {
    it(`${nome}: il bot non viene nemmeno chiamato`, async () => {
      let chiamate = 0;
      const finta = (async () => { chiamate++; return new Response("{}"); }) as unknown as typeof fetch;
      const r = await inoltraAlBot(richiesta("{}", { ...intestazioni }), "/api/admin/correggi", finta);
      expect(r.status).toBe(401);
      expect(chiamate).toBe(0);
    });
  }

  it("corpo troppo grande e metodo sbagliato", async () => {
    const finta = (async () => new Response("{}")) as unknown as typeof fetch;
    expect((await inoltraAlBot(richiesta("x".repeat(2_001)), "/api/admin/correggi", finta)).status).toBe(413);
    expect((await inoltraAlBot(richiesta("", { authorization: CODICE }, "GET"), "/api/admin/correggi", finta)).status).toBe(405);
  });

  it("bot irraggiungibile o risposta non JSON: messaggio leggibile, mai un'eccezione", async () => {
    const giu = (async () => { throw new Error("rete"); }) as unknown as typeof fetch;
    const r = await inoltraAlBot(richiesta("{}"), "/api/admin/correggi", giu);
    expect(r.status).toBe(502);
    expect(((await r.json()) as { errore: string }).errore).toMatch(/non risponde/);
    const html = (async () => new Response("<html>Render</html>", { status: 503 })) as unknown as typeof fetch;
    expect((await inoltraAlBot(richiesta("{}"), "/api/admin/correggi", html)).status).toBe(502);
  });
});
