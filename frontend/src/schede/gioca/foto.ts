/** Foto della bolletta -> JPEG ridimensionato (lato lungo max 1600 px, qualita' 0.85). Solo in memoria: niente URL blob (la CSP ammette img-src 'self' data:). */
export const LATO_MAX = 1600;

export interface FotoPronta {
  /** data URL JPEG, per l'anteprima */
  anteprima: string;
  /** base64 puro, senza prefisso data: (e' quello che va al Worker) */
  base64: string;
}

export async function preparaFoto(file: File): Promise<FotoPronta> {
  // imageOrientation: «from-image» rispetta l'orientamento EXIF delle foto del telefono
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const scala = Math.min(1, LATO_MAX / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bmp.width * scala));
    canvas.height = Math.max(1, Math.round(bmp.height * scala));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas non disponibile");
    ctx.fillStyle = "#fff"; // gli screenshot PNG trasparenti non diventino neri nel JPEG
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const anteprima = canvas.toDataURL("image/jpeg", 0.85);
    return { anteprima, base64: anteprima.slice(anteprima.indexOf(",") + 1) };
  } finally {
    bmp.close();
  }
}
