import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { activeProfile } from "@/lib/auth/session";

export const dynamic = "force-dynamic";
let prepare: (() => Promise<string>) | undefined;

export async function GET(): Promise<Response> {
  if (!(await activeProfile())) return new Response(null, { status: 401 });
  const data = process.env.PAPERDESK_LEGACY_DATA;
  if (!data) return new Response(null, { status: 404 });
  // Load the same pinned, hash-verifying cache used by the classic reader.
  const loader: typeof import("node:module") =
    process.getBuiltinModule("module");
  const load = loader.createRequire(path.resolve("../package.json"));
  const { createFormulaModel } = load("./lib/formula-model.cjs") as {
    createFormulaModel(folder: string): () => Promise<string>;
  };
  try {
    prepare ??= createFormulaModel(data);
    const file = await prepare();
    const bytes = fs.statSync(file).size;
    return new Response(
      Readable.toWeb(fs.createReadStream(file)) as ReadableStream<Uint8Array>,
      {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(bytes),
          "Cache-Control": "private, max-age=31536000, immutable",
        },
      },
    );
  } catch {
    return Response.json(
      { error: "无法加载已校验的公式模型，请重试。" },
      { status: 503 },
    );
  }
}
