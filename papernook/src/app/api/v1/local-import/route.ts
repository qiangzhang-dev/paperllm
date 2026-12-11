import { z } from "zod";
import { requestIdentity } from "@/lib/auth/access";
import { beginProfileActivity } from "@/lib/auth/profile-activity";
import { dataRoot } from "@/lib/data-dir";
import {
  RequestBodyError,
  readBoundedBytes,
  readBoundedJsonOrNull,
} from "@/lib/bounded-request";
import { localDocuments } from "@/lib/capture/local-documents";
import { MAX_PDF_BYTES } from "@/lib/pdf-limits";
import { rebuildIndex } from "@/lib/library/index-db";

export const dynamic = "force-dynamic";
const filenameSchema = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[^/\\\u0000-\u001f]+\.(pdf|txt|md|markdown)$/i);

export async function POST(request: Request): Promise<Response> {
  if (process.platform !== "win32") return new Response(null, { status: 404 });
  const identity = await requestIdentity();
  if (!identity?.capability || !identity.profile)
    return new Response(null, { status: 401 });
  const activity = beginProfileActivity(identity.capability);
  if (!activity) return new Response(null, { status: 403 });
  try {
    const options = {
      root: dataRoot(),
      username: identity.profile.username,
      authorize: () => !activity.cancelled(),
    };
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(120000),
    ]);
    let result;
    if (
      request.headers.get("content-type")?.split(";")[0] === "application/json"
    ) {
      const input = z
        .object({ url: z.string().url().max(4096) })
        .safeParse(await readBoundedJsonOrNull(request));
      if (!input.success)
        return Response.json(
          { error: "请输入公开文献链接。" },
          { status: 400 },
        );
      result = await localDocuments().importLink(
        options,
        input.data.url,
        signal,
      );
    } else {
      const filename = filenameSchema.safeParse(
        new URL(request.url).searchParams.get("name"),
      );
      if (!filename.success)
        return Response.json(
          { error: "请选择 PDF、TXT 或 Markdown 文件。" },
          { status: 400 },
        );
      const isText = !/\.pdf$/i.test(filename.data);
      const bytes = await readBoundedBytes(
        request,
        isText ? 25 * 1024 * 1024 : MAX_PDF_BYTES,
        signal,
      );
      result = await localDocuments().storeDocument({
        ...options,
        filename: filename.data,
        bytes,
        isText,
      });
    }
    rebuildIndex();
    return Response.json(result, { status: result.reused ? 200 : 201 });
  } catch (error) {
    if (
      error instanceof Error &&
      "publicMessage" in error &&
      typeof error.publicMessage === "string" &&
      "status" in error &&
      typeof error.status === "number" &&
      error.status >= 400 &&
      error.status <= 599
    )
      return Response.json(
        { error: error.publicMessage },
        { status: error.status },
      );
    if (error instanceof RequestBodyError)
      return Response.json({ error: error.message }, { status: error.status });
    if (error instanceof TypeError && error.message.includes("encoded data"))
      return Response.json(
        { error: "文件不是有效的 UTF-8 文本。" },
        { status: 422 },
      );
    return Response.json(
      { error: "文件未能导入。请核对文件格式；文本排版需要 Edge 或 Chrome。" },
      { status: 422 },
    );
  } finally {
    activity.finish();
  }
}
