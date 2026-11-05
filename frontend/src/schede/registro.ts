/**
 * Registro delle schede. Per aggiungere/rinominare una scheda si tocca SOLO qui
 * (e il file della scheda). Ogni scheda e' caricata a richiesta (un blocco di codice a parte):
 * il peso di una scheda non rallenta le altre.
 */
import { lazy, type ComponentType, type LazyExoticComponent } from "react";

export interface DefinizioneScheda {
  /** usato nell'indirizzo (#classifica) e negli id ARIA */
  id: string;
  etichetta: string;
  Componente: LazyExoticComponent<ComponentType>;
  /** lo stesso import() del componente: main.tsx lo avvia prima del render per la scheda iniziale */
  carica: () => Promise<{ default: ComponentType }>;
}

const scheda = (id: string, etichetta: string, carica: () => Promise<{ default: ComponentType }>): DefinizioneScheda => ({
  id, etichetta, carica, Componente: lazy(carica),
});

export const SCHEDE: readonly DefinizioneScheda[] = [
  scheda("classifica", "Classifica & Cassa", () => import("./ClassificaCassa")),
  scheda("gioca", "Gioca", () => import("./Gioca")),
  scheda("live", "Schedine Live", () => import("./SchedineLive")),
  scheda("confronto", "Confronto Giocate", () => import("./ConfrontoGiocate")),
  scheda("statistiche", "Statistiche", () => import("./Statistiche")),
  scheda("andamento", "Il mio andamento", () => import("./IlMioAndamento")),
  scheda("coppa", "Coppa", () => import("./Coppa")),
  scheda("regolamento", "Regolamento", () => import("./Regolamento")),
];
