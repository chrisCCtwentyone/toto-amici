import { lazy, Suspense, useEffect, useState } from "react";
import { MotionConfig } from "motion/react";
import { DatiProvider, useDati } from "./lib/DatiContext";
import Intestazione from "./shell/Intestazione";
import BannerStato from "./shell/BannerStato";
import Schede from "./shell/Schede";
import StatiPagina from "./shell/StatiPagina";
import TickerShell from "./shell/TickerShell";
import PiePagina from "./shell/PiePagina";
import PopupNovita from "./shell/PopupNovita";
import { Scheletro } from "./componenti";

// Pagina admin (#admin): fuori dalle schede, caricata solo da chi apre il link di /admin.
const PaginaAdmin = lazy(() => import("./admin/PaginaAdmin"));
const eAdmin = () => location.hash.startsWith("#admin");

function Contenuto() {
  const { fase } = useDati();
  const [admin, setAdmin] = useState(eAdmin);
  useEffect(() => {
    const alHash = () => setAdmin(eAdmin());
    window.addEventListener("hashchange", alHash);
    return () => window.removeEventListener("hashchange", alHash);
  }, []);
  return (
    <div className="flex min-h-dvh flex-col">
      <Intestazione />
      <BannerStato />
      <main className="flex flex-1 flex-col">
        {admin ? (
          <Suspense fallback={<Scheletro righe={5} />}><PaginaAdmin /></Suspense>
        ) : fase === "pronto" ? <Schede /> : <StatiPagina />}
      </main>
      <PiePagina />
      <TickerShell />
      {fase === "pronto" && !admin && <PopupNovita />}
    </div>
  );
}

export default function App() {
  return (
    // reducedMotion="user": con "riduci movimento" attivo motion toglie gli spostamenti e tiene solo le dissolvenze
    <MotionConfig reducedMotion="user">
      <DatiProvider>
        <Contenuto />
      </DatiProvider>
    </MotionConfig>
  );
}
