import { Card } from "../../componenti";

/** Riquadro di controllo dopo la lettura dalla foto: la lettura e' una PROPOSTA, la conferma la da' il giocatore. */
export default function ControlloFoto({ anteprima, nonLetti }: { anteprima: string; nonLetti: string[] }) {
  return (
    <Card bandiera="oro" titolo="Controlla la" evidenza="lettura">
      <p className="font-semibold text-ink">
        Controlla partita per partita che pronostico e quota siano quelli della foto. Se qualcosa non torna, correggilo tu: vale quello che invii.
      </p>
      <details className="mt-3">
        <summary className="flex min-h-11 cursor-pointer items-center gap-3 text-ink-2">
          <img src={anteprima} alt="La foto della tua bolletta" className="h-20 w-16 rounded-diretta border border-linea object-cover object-top" />
          <span>Tocca per ingrandire la foto</span>
        </summary>
        <img src={anteprima} alt="La foto della tua bolletta, ingrandita" className="mt-2 max-h-[70vh] w-full rounded-diretta border border-linea object-contain" />
      </details>
      {nonLetti.length > 0 && (
        <div className="mt-3 border-l-[6px] border-l-avviso-bordo bg-avviso-fondo px-3 py-2 text-ink">
          <p className="font-bold">Non sono riuscito a leggere:</p>
          <ul className="list-disc pl-5">
            {nonLetti.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
