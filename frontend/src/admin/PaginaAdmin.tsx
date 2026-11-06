/**
 * Pagina admin (#admin): correzioni delle schedine del sito per chi ha un link da /admin.
 * Ogni pulsante manda al bot la stessa correzione di /correggi; quello che il bot risponde
 * compare qui sotto, cosi' com'e'. Nessun dato nuovo esce: le schedine mostrate sono quelle
 * delle giornate chiuse, gia' pubbliche (/api/consegne).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Card, Pulsante, Scheletro, StatoVuoto } from "../componenti";
import { caricaConsegne, caricaGiornataAperta } from "../lib/api";
import { etichettaPronostico, tipoDi, DOPPIE, FISSE, VARIABILI, VARIABILI_COMBO, type Consegna, type GiornataAperta, type RigaConsegnata } from "../../worker/schedina";
import { chiSono, correggi, dimenticaCodice, ErroreAdmin, prendiCodice } from "./api";

const PRONOSTICI = [...FISSE, ...DOPPIE, ...VARIABILI, ...FISSE.flatMap((f) => VARIABILI_COMBO.map((v) => `${f}+${v}`))];
const CAMPO = "min-h-11 rounded-diretta border-2 border-linea bg-superficie-2 px-3 text-ink";
const quotaTesto = (q: unknown) => (typeof q === "number" && q > 0 ? q.toFixed(2).replace(".", ",") : "");

interface Voce { quando: string; testo: string; tipo: "ok" | "errore" }

function RigaModifica({ riga, indice, occupato, onCorreggi }: {
  riga: RigaConsegnata & { quota?: number }; indice: number; occupato: boolean;
  onCorreggi: (argomenti: string[]) => void;
}) {
  const [quota, setQuota] = useState(quotaTesto(riga.quota));
  const [pronostico, setPronostico] = useState(riga.pronostico);
  useEffect(() => {
    setQuota(quotaTesto(riga.quota));
    setPronostico(riga.pronostico);
  }, [riga.quota, riga.pronostico]);
  const idQuota = `admin-quota-${indice}`;
  const idPron = `admin-pron-${indice}`;
  const quotaValida = /^\d{1,4}([.,]\d{1,2})?$/.test(quota.trim());
  return (
    <li className="grid gap-2 border-b border-linea py-3 last:border-b-0">
      <p className="font-semibold text-ink">
        <span className="tabulare text-ink-2">{indice}.</span> {riga.partita}
        <span className="ml-2 text-ink-2">
          {etichettaPronostico(riga.pronostico)} · {tipoDi(riga.pronostico) ?? "?"}
          {riga.quota ? ` · quota ${quotaTesto(riga.quota)}` : riga.quota_alta ? " · ★ (solo stella)" : " · quota non indicata"}
        </span>
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <label htmlFor={idQuota} className="block text-sm text-ink-2">Quota esatta</label>
          <input id={idQuota} type="text" inputMode="decimal" placeholder="Es. 1,85" value={quota}
            onChange={(e) => setQuota(e.target.value)} className={`${CAMPO} w-28`} />
        </div>
        <Pulsante disabled={occupato || !quotaValida || quota.trim() === quotaTesto(riga.quota)}
          onClick={() => onCorreggi([String(indice), "quota", quota.trim()])}>Salva quota</Pulsante>
        <div>
          <label htmlFor={idPron} className="block text-sm text-ink-2">Pronostico</label>
          <select id={idPron} value={pronostico} onChange={(e) => setPronostico(e.target.value)} className={CAMPO}>
            {PRONOSTICI.map((p) => <option key={p} value={p}>{etichettaPronostico(p)}</option>)}
          </select>
        </div>
        <Pulsante disabled={occupato || pronostico === riga.pronostico}
          onClick={() => onCorreggi([String(indice), pronostico])}>Cambia</Pulsante>
      </div>
    </li>
  );
}

function Schedina({ consegna, occupato, onCorreggi }: {
  consegna: Consegna; occupato: boolean; onCorreggi: (argomenti: string[]) => void;
}) {
  const [vincita, setVincita] = useState(consegna.vincita.toFixed(2).replace(".", ","));
  useEffect(() => setVincita(consegna.vincita.toFixed(2).replace(".", ",")), [consegna.vincita]);
  return (
    <Card titolo={consegna.giocatore} evidenza={`Giornata ${consegna.giornata}`} bandiera="accento">
      <ol>
        {consegna.righe.map((r, i) => (
          <RigaModifica key={`${r.partita_id}`} riga={r} indice={i + 1} occupato={occupato} onCorreggi={onCorreggi} />
        ))}
      </ol>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <div>
          <label htmlFor="admin-vincita" className="block text-sm text-ink-2">Vincita potenziale (€)</label>
          <input id="admin-vincita" type="text" inputMode="decimal" value={vincita}
            onChange={(e) => setVincita(e.target.value)} className={`${CAMPO} w-40`} />
        </div>
        <Pulsante disabled={occupato || !vincita.trim()} onClick={() => onCorreggi(["vincita", vincita.trim()])}>Salva vincita</Pulsante>
      </div>
      <p className="mt-3 text-sm text-ink-2">
        Dopo che la schedina è entrata nel foglio Google si può cambiare solo la quota esatta: pronostico e vincita
        si correggono nel foglio. Il bot te lo dice se succede.
      </p>
    </Card>
  );
}

export default function PaginaAdmin() {
  const [codice] = useState(prendiCodice);
  const [nome, setNome] = useState<string | null>(null);
  const [erroreAccesso, setErroreAccesso] = useState("");
  const [aperta, setAperta] = useState<GiornataAperta | null>(null);
  const [giornata, setGiornata] = useState<number | null>(null);
  const [giocatore, setGiocatore] = useState("");
  const [schedine, setSchedine] = useState<Consegna[] | null>(null);
  const [occupato, setOccupato] = useState(false);
  const [registro, setRegistro] = useState<Voce[]>([]);

  useEffect(() => {
    if (!codice) return;
    chiSono(codice).then((r) => setNome(r.nome)).catch((e: unknown) => {
      if (e instanceof ErroreAdmin && e.stato === 401) dimenticaCodice();
      setErroreAccesso(e instanceof Error ? e.message : "Errore: riprova.");
    });
    caricaGiornataAperta().then(setAperta).catch(() => setErroreAccesso("Non riesco a leggere le giornate: riprova fra poco."));
  }, [codice]);

  const chiuse = useMemo(() => {
    if (!aperta) return [];
    const ultima = Date.parse(aperta.scadenza_il) <= Date.now() ? aperta.giornata : aperta.giornata - 1;
    return Array.from({ length: Math.max(0, ultima) }, (_, i) => ultima - i);
  }, [aperta]);

  useEffect(() => {
    if (giornata === null && chiuse.length) setGiornata(chiuse[0]!);
  }, [chiuse, giornata]);

  useEffect(() => {
    if (giornata === null) return;
    setSchedine(null);
    caricaConsegne(giornata).then((r) => setSchedine(r.chiusa ? r.schedine : [])).catch(() => setSchedine([]));
  }, [giornata]);

  const scelta = schedine?.find((s) => s.giocatore === giocatore) ?? null;

  const annota = (testo: string, tipo: Voce["tipo"]) =>
    setRegistro((r) => [{ quando: new Date().toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" }), testo, tipo }, ...r].slice(0, 20));

  const onCorreggi = useCallback(async (argomenti: string[]) => {
    if (!codice || giornata === null || !giocatore) return;
    setOccupato(true);
    try {
      const esito = await correggi(codice, giocatore, giornata, argomenti);
      for (const m of [...esito.messaggi].reverse()) annota(m, esito.corretta ? "ok" : "errore");
      if (esito.consegna) {
        const nuova = esito.consegna;
        setSchedine((ss) => (ss ?? []).map((s) => (s.giocatore === nuova.giocatore ? nuova : s)));
      }
    } catch (e) {
      if (e instanceof ErroreAdmin) {
        for (const m of [...e.messaggi].reverse()) annota(m, "errore");
        if (e.stato === 401) {
          dimenticaCodice();
          setErroreAccesso(e.message);
        }
      }
      annota(e instanceof Error ? e.message : "Errore: riprova.", "errore");
    } finally {
      setOccupato(false);
    }
  }, [codice, giornata, giocatore]);

  if (!codice || erroreAccesso) {
    return (
      <div className="mx-auto grid w-full max-w-3xl gap-4 px-4 pt-4">
        <StatoVuoto titolo="Pagina riservata agli admin">
          {erroreAccesso || "Per entrare scrivi /admin al bot su Telegram e apri il link che ti manda (vale 12 ore)."}
        </StatoVuoto>
        <p><a className="underline" href="#classifica">Torna al sito</a></p>
      </div>
    );
  }

  return (
    <div className="mx-auto grid w-full max-w-3xl gap-4 px-4 pt-4 pb-10">
      <Card titolo="Pagina admin" evidenza={nome ? `Ciao ${nome}` : undefined} bandiera="oro">
        {nome === null ? <Scheletro righe={1} /> : (
          <p className="text-ink-2">
            Correggi le schedine del sito delle giornate chiuse. Ogni modifica la applica il bot, con le stesse regole di
            /correggi; gli altri admin ricevono l'avviso su Telegram. <a className="underline" href="#classifica">Torna al sito</a>
          </p>
        )}
        <div className="mt-4 flex flex-wrap gap-3">
          <div>
            <label htmlFor="admin-giornata" className="block text-sm text-ink-2">Giornata</label>
            <select id="admin-giornata" className={CAMPO} value={giornata ?? ""} onChange={(e) => setGiornata(Number(e.target.value))}>
              {chiuse.map((g) => <option key={g} value={g}>Giornata {g}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="admin-giocatore" className="block text-sm text-ink-2">Giocatore</label>
            <select id="admin-giocatore" className={CAMPO} value={giocatore} onChange={(e) => setGiocatore(e.target.value)}>
              <option value="">Scegli</option>
              {(aperta?.giocatori ?? []).map((g) => (
                <option key={g} value={g}>{g}{schedine && !schedine.some((s) => s.giocatore === g) ? " (nessuna dal sito)" : ""}</option>
              ))}
            </select>
          </div>
        </div>
      </Card>

      {schedine === null ? <Scheletro righe={4} /> : !giocatore ? null : scelta ? (
        <Schedina consegna={scelta} occupato={occupato} onCorreggi={onCorreggi} />
      ) : (
        <StatoVuoto titolo="Nessuna schedina dal sito">
          {giocatore} non ha consegnato dal sito in Giornata {giornata}: se l'ha mandata in foto, si corregge nel foglio.
        </StatoVuoto>
      )}

      {occupato && <p role="status" className="text-ink-2">Il bot sta applicando la correzione… (se dormiva può volerci un minuto)</p>}
      {registro.length > 0 && (
        <Card titolo="Risposte del bot" livello={3}>
          <ul className="grid gap-2" aria-live="polite">
            {registro.map((v, i) => (
              <li key={i} className={`whitespace-pre-line border-l-4 pl-3 text-sm ${v.tipo === "ok" ? "border-l-accento" : "border-l-live"}`}>
                <span className="text-ink-2">{v.quando}</span> {v.testo}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
