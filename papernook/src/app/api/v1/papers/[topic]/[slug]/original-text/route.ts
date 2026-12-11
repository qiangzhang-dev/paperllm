import fs from "node:fs/promises";
import path from "node:path";
import { activeProfile } from "@/lib/auth/session";
import { getPaper } from "@/lib/library/papers";
import { isValidSlug } from "@/lib/library/slug";

export const dynamic = "force-dynamic";
export async function GET(
  _request: Request,
  context: { params: Promise<{ topic: string; slug: string }> },
): Promise<Response> {
  if (!(await activeProfile())) return new Response(null, { status: 401 });
  const { topic, slug } = await context.params;
  const paper =
    isValidSlug(topic) && isValidSlug(slug) ? getPaper(topic, slug) : null;
  if (!paper?.meta.originalText) return new Response(null, { status: 404 });
  const bytes = await fs.readFile(
    path.join(paper.companionDir, "original.txt"),
  );
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Content-Disposition":
        "attachment; filename*=UTF-8''" +
        encodeURIComponent(paper.meta.originalFilename || "source.txt").replace(
          /'/g,
          "%27",
        ),
    },
  });
}
