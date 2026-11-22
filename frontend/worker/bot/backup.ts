// Backup settimanale (task_backup_periodico di bot_telegram.py): stesso file di Render, costruito come funzione pura.

export interface FogliBackup {
  giocate: unknown[][];
  classifica: unknown[][];
  cassa: unknown[][];
}

const formatoRoma = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

/** "YYYY-MM-DD HH:MM:SS" a Roma, come strftime del Python. */
function dataOraRoma(ms: number): string {
  const p: Record<string, string> = {};
  for (const parte of formatoRoma.formatToParts(ms)) p[parte.type] = parte.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** json.dump(backup, ensure_ascii=False, indent=2): JSON.stringify con indent 2 da' lo stesso testo (liste vuote "[]", niente escape non-ASCII). */
export function costruisciBackup(fogli: FogliBackup, adessoMs: number): { nomeFile: string; contenuto: string; didascalia: string } {
  const esportatoIl = dataOraRoma(adessoMs);
  const data = esportatoIl.slice(0, 10);
  return {
    nomeFile: `backup_toto_amici_${data}.json`,
    contenuto: JSON.stringify({ esportato_il: esportatoIl, giocate: fogli.giocate, classifica: fogli.classifica, cassa: fogli.cassa }, null, 2),
    didascalia: `💾 Backup — ${data}\n${fogli.giocate.length} righe in Giocate.`,
  };
}
