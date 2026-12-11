import path from "node:path";

interface ImportedPaper {
  topic: string;
  slug: string;
  reused: boolean;
}
interface LocalDocuments {
  storeDocument(options: {
    root: string;
    username: string;
    filename: string;
    bytes: Uint8Array;
    isText: boolean;
    authorize(): boolean;
  }): Promise<ImportedPaper>;
  importLink(
    options: { root: string; username: string; authorize(): boolean },
    url: string,
    signal: AbortSignal,
  ): Promise<ImportedPaper>;
  migrateLegacy(
    root: string,
    data: string,
    username: string,
    authorize: () => boolean,
  ): Promise<number>;
}
export function localDocuments(): LocalDocuments {
  const nodeModule: typeof import("node:module") =
    process.getBuiltinModule("module");
  return nodeModule.createRequire(path.resolve("package.json"))(
    "./scripts/windows/library/documents.cjs",
  ) as LocalDocuments;
}
