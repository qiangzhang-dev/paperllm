import { expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { PDFDocument, PDFName, PDFString } from "pdf-lib";
import { readFocus, focusedEvidence } from "@/lib/library/focused-reading";
import type { AgentProvider } from "@/lib/agent/types";
it("reads the requested PDF pages and resolves uniquely identified bookmark page ranges", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "paperdesk-scope-"));
  const file = path.join(folder, "fixture.pdf");
  try {
    const pdf = await PDFDocument.create();
    const pages = ["First evidence", "Method evidence", "Results evidence"].map(
      (text) => {
        const p = pdf.addPage();
        p.drawText(text);
        return p;
      },
    );
    const outlines = pdf.context.obj({ Type: "Outlines", Count: 2 });
    const parent = pdf.context.register(outlines);
    const methods = pdf.context.obj({
      Title: PDFString.of("Methods"),
      Parent: parent,
      Dest: [pages[1].ref, PDFName.of("Fit")],
    });
    const results = pdf.context.obj({
      Title: PDFString.of("Results"),
      Parent: parent,
      Dest: [pages[2].ref, PDFName.of("Fit")],
    });
    const m = pdf.context.register(methods),
      r = pdf.context.register(results);
    outlines.set(PDFName.of("First"), m);
    outlines.set(PDFName.of("Last"), r);
    methods.set(PDFName.of("Next"), r);
    results.set(PDFName.of("Prev"), m);
    pdf.catalog.set(PDFName.of("Outlines"), parent);
    fs.writeFileSync(file, await pdf.save());
    const signal = AbortSignal.timeout(35000);
    expect(
      await readFocus(file, { kind: "pages", from: 2, to: 2 }, signal),
    ).toEqual([{ page: 2, text: "Method evidence" }]);
    expect(
      (
        await readFocus(file, { kind: "section", title: "Results" }, signal)
      ).map((p) => p.page),
    ).toEqual([3]);
    expect(
      (await readFocus(file, { kind: "whole" }, signal)).map((p) => p.page),
    ).toEqual([1, 2, 3]);
    await expect(
      readFocus(file, { kind: "section", title: "Missing" }, signal),
    ).rejects.toThrow(/书签/);
  } finally {
    if (
      path.dirname(folder) === path.resolve(os.tmpdir()) &&
      path.basename(folder).startsWith("paperdesk-scope-")
    )
      fs.rmSync(folder, { recursive: true, force: true });
  }
});
it("reads every part of a long selected range before composing a reply", async () => {
  const execute = vi.fn().mockResolvedValue("page notes");
  const agent = { execute } as unknown as AgentProvider;
  const evidence = await focusedEvidence(
    [
      { page: 1, text: "a".repeat(36000) },
      { page: 2, text: "last-page".repeat(6000) },
    ],
    agent,
    { prompt: "Find evidence" },
  );
  expect(execute.mock.calls.length).toBeGreaterThan(1);
  expect(
    execute.mock.calls.some(([turn]) => turn.system.includes("last-page")),
  ).toBe(true);
  expect(evidence).toContain("page notes");
});
