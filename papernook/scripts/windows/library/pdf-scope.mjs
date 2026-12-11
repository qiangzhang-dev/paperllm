import fs from "node:fs/promises";
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";

const [file, raw] = process.argv.slice(2);
const scope = JSON.parse(raw);
const task = getDocument({
  data: new Uint8Array(await fs.readFile(file)),
  isEvalSupported: false,
  disableFontFace: true,
  useSystemFonts: false,
  useWorkerFetch: false,
  verbosity: VerbosityLevel.ERRORS,
});
const pdf = await task.promise;
try {
  let start = 1,
    end = pdf.numPages;
  if (scope.kind === "pages") {
    start = scope.from;
    end = scope.to;
  }
  if (scope.kind === "section") {
    const entries = [];
    async function visit(items, level) {
      for (const item of items) {
        const dest =
          typeof item.dest === "string"
            ? await pdf.getDestination(item.dest)
            : item.dest;
        if (Array.isArray(dest) && dest[0] != null) {
          const page =
            1 +
            (Number.isInteger(dest[0])
              ? dest[0]
              : await pdf.getPageIndex(dest[0]));
          entries.push({ title: item.title.trim().toLowerCase(), level, page });
        }
        if (item.items?.length) await visit(item.items, level + 1);
      }
    }
    await visit((await pdf.getOutline()) ?? [], 0);
    const query = scope.title.trim().toLowerCase();
    let matches = entries.filter((e) => e.title === query);
    if (!matches.length)
      matches = entries.filter((e) => e.title.includes(query));
    if (matches.length !== 1) {
      process.stdout.write(
        JSON.stringify({
          error: "请输入唯一的 PDF 书签标题，或按页码选取章节。",
        }),
      );
      process.exitCode = 0;
    } else {
      const selected = matches[0];
      start = selected.page;
      const next = entries
        .slice(entries.indexOf(selected) + 1)
        .find((e) => e.level <= selected.level);
      // Include the boundary page: two headings may share the same PDF page.
      end = next ? next.page : pdf.numPages;
    }
    if (matches.length !== 1) start = 0;
  }
  if (start !== 0) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 1 ||
      start > end ||
      end > pdf.numPages
    )
      throw Error("Requested pages fall outside the document.");
    const pages = [];
    let size = 0;
    for (let number = start; number <= end; number++) {
      const page = await pdf.getPage(number);
      const reader = page.streamTextContent().getReader();
      let text = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const part = value.items
            .filter((i) => typeof i.str === "string")
            .map((i) => i.str + (i.hasEOL ? "\n" : " "))
            .join("");
          size += part.length;
          if (size > 2_000_000)
            throw Error("Selection exceeds the processing limit.");
          text += part;
        }
      } finally {
        await reader.cancel().catch(() => {});
        page.cleanup();
      }
      pages.push({ page: number, text: text.trim() });
    }
    process.stdout.write(JSON.stringify({ pages }));
  }
} finally {
  await task.destroy();
}
