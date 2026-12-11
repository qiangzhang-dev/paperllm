import { NextResponse } from "next/server";
import { requestIdentity } from "@/lib/auth/access";
import { markWizardDone } from "@/lib/auth/users";
import { localDocuments } from "@/lib/capture/local-documents";
import { dataRoot } from "@/lib/data-dir";
import { rebuildIndex } from "@/lib/library/index-db";
import { beginProfileActivity } from "@/lib/auth/profile-activity";

export const dynamic = "force-dynamic";

export async function POST(): Promise<NextResponse> {
  const identity = await requestIdentity();
  if (!identity?.profile)
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  const old = process.env.PAPERDESK_LEGACY_DATA;
  if (
    process.platform === "win32" &&
    old &&
    identity.isAdmin &&
    identity.capability
  ) {
    const activity = beginProfileActivity(identity.capability);
    if (!activity)
      return NextResponse.json({ error: "Profile changed." }, { status: 409 });
    try {
      if (
        await localDocuments().migrateLegacy(
          dataRoot(),
          old,
          identity.profile.username,
          () => !activity.cancelled(),
        )
      )
        rebuildIndex();
    } catch {
      return NextResponse.json(
        { error: "旧文献库导入中断，重试将从已完成的文献继续。" },
        { status: 503 },
      );
    } finally {
      activity.finish();
    }
  }
  await markWizardDone(identity.profile.username, identity.token);
  return NextResponse.json({ ok: true });
}
