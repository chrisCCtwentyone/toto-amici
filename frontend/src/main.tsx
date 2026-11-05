import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./font.css";
import "./index.css";
import App from "./App";
import { installaRicaricaDopoDeploy } from "./lib/ricaricaDopoDeploy";
import { SCHEDE } from "./schede/registro";

installaRicaricaDopoDeploy();

// Il blocco della scheda indicata dall'indirizzo parte subito, senza aspettare il render:
// React.lazy in schede/registro.ts userà lo stesso modulo (import() è in cache).
(SCHEDE.find((s) => `#${s.id}` === location.hash) ?? SCHEDE[0])?.carica().catch(() => {});

// Solo in sviluppo: /?vetrina mostra i componenti condivisi con dati veri.
const Vetrina = import.meta.env.DEV ? lazy(() => import("./vetrina/Vetrina")) : null;
const inVetrina = import.meta.env.DEV && new URLSearchParams(location.search).has("vetrina");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {inVetrina && Vetrina ? (
      <Suspense>
        <Vetrina />
      </Suspense>
    ) : (
      <App />
    )}
  </StrictMode>,
);
