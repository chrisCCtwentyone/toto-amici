import { useState } from "react";
import { Card, SelettoreGiocatore, StatoVuoto, TitoloSezione } from "../componenti";
import { useSnapshot } from "../lib/DatiContext";
import { formattaConSegno, formattaEuro, formattaIntero, formattaOrdinale, formattaPercentuale } from "../lib/format";
import type { GiornataProfilo, ProfiloGiocatore, Tasso, TassoSquadra } from "../tipi/snapshot";
import { MIN_PRONOSTICI_SQUADRA } from "./mio-andamento/costanti";
import { descriviPosizioni, ETICHETTA_GRUPPO, ETICHETTA_TIPOLOGIA, giocatoreIniziale, leggiSalvato, puntiGrafico, salvaScelta } from "./mio-andamento/logica";

const LARG = 320;
const ALT = 120;
const MARGINE = 14;

/** Linea della posizione giornata per giornata (1° in alto). Il disegno e' decorativo: i numeri sono nella tabella. */
function GraficoPosizioni({ posizioni, giocatori }: { posizioni: number[]; giocatori: number }) {
  const punti = puntiGrafico(posizioni, giocatori).map((p) => ({ x: MARGINE + p.x * (LARG - 2 * MARGINE), y: MARGINE + p.y * (ALT - 2 * MARGINE) }));
  const ultimo = punti.at(-1);
  return (
    <svg viewBox={`0 0 ${LARG} ${ALT}`} role="img" aria-label={descriviPosizioni(posizioni)} className="h-auto w-full max-w-xl">
      <line x1={MARGINE} x2={LARG - MARGINE} y1={MARGINE} y2={MARGINE} className="stroke-linea" strokeDasharray="3 4" />
      <line x1={MARGINE} x2={LARG - MARGINE} y1={ALT - MARGINE} y2={ALT - MARGINE} className="stroke-linea" strokeDasharray="3 4" />
      <text x={MARGINE} y={MARGINE - 3} className="fill-ink-2" fontSize="10">1°</text>
      <text x={MARGINE} y={ALT - 3} className="fill-ink-2" fontSize="10">{giocatori}°</text>
      <polyline points={punti.map((p) => `${p.x},${p.y}`).join(" ")} fill="none" className="stroke-marchio" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />
      {ultimo && <circle cx={ultimo.x} cy={ultimo.y} r="5" className="fill-live" />}
    </svg>
  );
}

function BarraTasso({ etichetta, t }: { etichetta: string; t: Tasso }) {
  const pieno = t.totali > 0 && t.win_rate !== null;
  return (
    <li className="py-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 truncate font-semibold text-ink">{etichetta}</span>
        <span className="tabulare flex-none text-ink-2">
          {pieno ? (
            <>
              {formattaIntero(t.vinte)} su {formattaIntero(t.totali)} · <strong className="text-ink">{formattaPercentuale(t.win_rate!, 1)}</strong>
            </>
          ) : (
            "—"
          )}
        </span>
      </div>
      {/* la barra ripete la stessa cifra in forma grafica: scala 0-100, non un calcolo */}
      <span aria-hidden="true" className="mt-1 block h-1.5 w-full bg-traccia">
        <span className="block h-full bg-marchio" style={{ width: `${Math.min(100, Math.max(0, t.win_rate ?? 0))}%` }} />
      </span>
    </li>
  );
}

function Tessera({ etichetta, valore, nota }: { etichetta: string; valore: string; nota?: string }) {
  return (
    <div className="bg-superficie-2 px-3 py-2.5">
      <dt className="font-display text-sm font-extrabold uppercase tracking-wider text-ink-2">{etichetta}</dt>
      <dd className="tabulare mt-0.5 font-display text-3xl font-extrabold leading-none text-ink">{valore}</dd>
      {nota && <dd className="mt-1 text-sm text-ink-2">{nota}</dd>}
    </div>
  );
}

function Giornata({ etichetta, g }: { etichetta: string; g: GiornataProfilo | null }) {
  return <Tessera etichetta={etichetta} valore={g ? `${formattaIntero(g.punti)} pt` : "—"} nota={g ? `Giornata ${g.giornata}` : "Nessun dato"} />;
}

function Squadre({ titolo, squadre }: { titolo: string; squadre: TassoSquadra[] }) {
  return (
    <div>
      <h4 className="font-display text-lg font-extrabold uppercase tracking-wide text-ink">{titolo}</h4>
      {squadre.length === 0 ? (
        <p className="text-sm text-ink-2">Ancora nessuna.</p>
      ) : (
        <ul className="list-none p-0">{squadre.map((s) => <BarraTasso key={s.squadra} etichetta={s.squadra} t={s} />)}</ul>
      )}
    </div>
  );
}

function Profilo({ p, posizione, punti, giocatori }: { p: ProfiloGiocatore; posizione: number | null; punti: number | null; giocatori: number }) {
  const { schedine: sc } = p;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <Card titolo="In classifica" evidenza={p.nome} livello={2} bandiera="accento">
        <dl className="grid grid-cols-2 gap-2">
          <Tessera etichetta="Posizione" valore={posizione === null ? "—" : formattaOrdinale(posizione)} nota={`su ${giocatori} giocatori`} />
          <Tessera etichetta="Punti" valore={punti === null ? "—" : formattaIntero(punti)} />
          <Giornata etichetta="Giornata migliore" g={p.giornata_migliore} />
          <Giornata etichetta="Giornata peggiore" g={p.giornata_peggiore} />
        </dl>
        {p.posizioni.length > 0 ? (
          <div className="mt-4">
            <h3 className="font-display text-lg font-extrabold uppercase tracking-wide text-ink">Posizione giornata per giornata</h3>
            <GraficoPosizioni posizioni={p.posizioni} giocatori={giocatori} />
            <details className="mt-1">
              <summary className="min-h-11 cursor-pointer py-2.5 text-sm font-semibold text-accento-testo">Vedi i numeri</summary>
              <div role="region" aria-label="Posizione per giornata, tabella" tabIndex={0} className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                  <caption className="solo-lettori">Posizione in classifica dopo ogni giornata</caption>
                  <thead>
                    <tr className="font-display text-base font-extrabold uppercase tracking-wide text-ink-2">
                      <th scope="col" className="py-1.5 pr-3 text-left">Giornata</th>
                      <th scope="col" className="py-1.5 pr-3 text-right">Posizione</th>
                      <th scope="col" className="py-1.5 text-right">Posizioni guadagnate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.posizioni.map((pos, i) => (
                      <tr key={i} className="border-t border-linea">
                        <th scope="row" className="py-1.5 pr-3 text-left font-semibold">{i + 1}</th>
                        <td className="tabulare py-1.5 pr-3 text-right">{formattaOrdinale(pos)}</td>
                        <td className="tabulare py-1.5 text-right text-ink-2">{i === 0 ? "—" : formattaConSegno(p.posizioni[i - 1]! - pos)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </div>
        ) : (
          <p className="mt-3 text-ink-2">L'andamento comparirà dopo la prima giornata giocata.</p>
        )}
      </Card>

      <Card titolo="Pronostici" evidenza="azzeccati" livello={2} bandiera="marchio">
        {p.pronostici.totali === 0 ? (
          <p className="text-ink-2">Ancora nessun pronostico giocato: le percentuali compariranno con le prime partite finite.</p>
        ) : (
          <>
            <p className="tabulare font-display text-5xl font-extrabold leading-none text-ink">{formattaPercentuale(p.pronostici.win_rate ?? 0, 1)}</p>
            <p className="mt-1 text-ink-2">{formattaIntero(p.pronostici.vinte)} presi su {formattaIntero(p.pronostici.totali)} già giocati</p>
            <h3 className="mt-4 font-display text-lg font-extrabold uppercase tracking-wide text-ink">Per tipo di giocata</h3>
            <ul className="list-none p-0">
              {p.per_tipologia.map((t) => <BarraTasso key={t.tipologia} etichetta={ETICHETTA_TIPOLOGIA[t.tipologia]} t={t} />)}
            </ul>
            <h3 className="mt-4 font-display text-lg font-extrabold uppercase tracking-wide text-ink">Per pronostico</h3>
            <ul className="list-none p-0">
              {p.per_pronostico.map((t) => <BarraTasso key={t.gruppo} etichetta={ETICHETTA_GRUPPO[t.gruppo]} t={t} />)}
            </ul>
            <p className="mt-2 text-sm text-ink-2">Contano solo le partite finite: quelle in corso o da verificare restano fuori.</p>
          </>
        )}
      </Card>

      <Card titolo="Schedine" evidenza="e cassa" livello={2} bandiera="oro">
        <dl className="grid grid-cols-2 gap-2">
          <Tessera etichetta="Giocate" valore={formattaIntero(sc.giocate)} />
          <Tessera etichetta="Chiuse" valore={formattaIntero(sc.vinte)} nota="tutti i pronostici presi" />
          <Tessera etichetta="Vincite" valore={formattaEuro(sc.vincite)} nota="delle schedine chiuse" />
          <Tessera etichetta="Versato in cassa" valore={formattaEuro(sc.versato_cassa)} />
        </dl>
      </Card>

      <Card titolo="Le squadre" evidenza="su cui punti" livello={2} bandiera="live">
        {p.squadre_migliori.length === 0 && p.squadre_peggiori.length === 0 ? (
          <p className="text-ink-2">
            Servono almeno {MIN_PRONOSTICI_SQUADRA} pronostici giocati sulla stessa squadra per dire se ti porta bene o male: succederà andando avanti con le giornate.
          </p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Squadre titolo="Ti portano bene" squadre={p.squadre_migliori} />
            <Squadre titolo="Ti portano male" squadre={p.squadre_peggiori} />
          </div>
        )}
        {(p.squadre_migliori.length > 0 || p.squadre_peggiori.length > 0) && (
          <p className="mt-2 text-sm text-ink-2">Conta solo quando punti sulla squadra (1, 1X, 2, X2), con almeno {MIN_PRONOSTICI_SQUADRA} pronostici giocati.</p>
        )}
      </Card>
    </div>
  );
}

/** Scheda «Il mio andamento» (§8bis): solo presentazione, tutti i numeri arrivano gia' calcolati dallo snapshot. */
export default function IlMioAndamento() {
  const { profili, classifica } = useSnapshot();
  const [scelto, setScelto] = useState<string | null>(leggiSalvato);
  const elenco = profili ?? [];
  const nomi = elenco.map((p) => p.nome);
  const nome = giocatoreIniziale(nomi, scelto);
  const profilo = elenco.find((p) => p.nome === nome);
  const riga = classifica.giocatori.find((g) => g.nome === nome);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 pb-4">
      <div>
        <TitoloSezione evidenza="andamento">Il mio</TitoloSezione>
        <p className="-mt-1 text-sm text-ink-2">Scegli un giocatore e guarda come sta andando: posizione, pronostici azzeccati, schedine e squadre.</p>
      </div>

      {!profilo || nome === null ? (
        <StatoVuoto titolo="Statistiche personali in arrivo">
          I dati personali compariranno al prossimo aggiornamento dei risultati.
        </StatoVuoto>
      ) : (
        <>
          <SelettoreGiocatore
            giocatori={nomi}
            valore={nome}
            etichetta="Giocatore"
            onChange={(n) => {
              setScelto(n);
              salvaScelta(n);
            }}
          />
          <Profilo p={profilo} posizione={riga?.posizione ?? null} punti={riga?.punti_totali ?? null} giocatori={classifica.giocatori.length} />
        </>
      )}
    </div>
  );
}
