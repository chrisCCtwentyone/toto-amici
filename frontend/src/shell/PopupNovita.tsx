import { useEffect, useRef, useState } from "react";
import { Pulsante } from "../componenti";
import { leggiNovitaViste, novitaDaMostrare, segnaNovitaViste } from "../lib/novita";

/** Finestra con le novita' della versione, una volta sola per versione (<dialog> nativo: focus e Esc gestiti dal browser). */
export default function PopupNovita() {
  const [novita] = useState(() => novitaDaMostrare(leggiNovitaViste()));
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (novita && d && !d.open) d.showModal();
  }, [novita]);
  if (!novita) return null;
  return (
    <dialog
      ref={ref}
      aria-labelledby="titolo-novita"
      onClose={segnaNovitaViste}
      className="m-auto w-[min(92vw,32rem)] rounded-diretta border border-linea bg-superficie p-6 text-ink shadow-card backdrop:bg-black/60"
    >
      <p className="m-0 text-sm text-ink-2">Versione {novita.versione} · {novita.data}</p>
      <h2 id="titolo-novita" className="titolo-diretta mb-3 mt-1 text-2xl text-ink">Che novità!</h2>
      <ul className="m-0 grid gap-2 pl-5">
        {novita.voci.map((v) => <li key={v}>{v}</li>)}
      </ul>
      <form method="dialog" className="mt-5">
        <Pulsante variante="primario" type="submit" autoFocus>Ho capito</Pulsante>
      </form>
    </dialog>
  );
}
