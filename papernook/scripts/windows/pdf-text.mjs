import fs from "node:fs/promises";
import { once } from "node:events";
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";

const file = process.argv[2];
const limit = Number(process.argv[3]);
if (!file || !Number.isSafeInteger(limit) || limit < 1)
  throw new Error("Invalid PDF text extraction request");
const loading = getDocument({
  data: new Uint8Array(await fs.readFile(file)),
  isEvalSupported: false,
  useSystemFonts: false,
  disableFontFace: true,
  useWorkerFetch: false,
  verbosity: VerbosityLevel.ERRORS,
});
const document = await loading.promise;
try {
  let bytes = 0;
  for (let number = 1; number <= document.numPages && bytes < limit; number++) {
    const page = await document.getPage(number);
    const stream = page.streamTextContent().getReader();
    try {
      while (bytes < limit) {
        const { done, value } = await stream.read();
        if (done) break;
        const text = value.items
          .filter((item) => typeof item.str === "string")
          .map((item) => item.str + (item.hasEOL ? "\n" : " "))
          .join("");
        const chunk = Buffer.from(text).subarray(0, limit - bytes);
        bytes += chunk.length;
        if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
      }
    } finally {
      await stream.cancel().catch(() => {});
      page.cleanup();
    }
    if (bytes < limit) {
      process.stdout.write("\f");
      bytes++;
    }
  }
} finally {
  await loading.destroy();
}
