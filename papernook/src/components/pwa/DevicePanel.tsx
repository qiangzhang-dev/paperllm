"use client";

import "thesidedoor/styles.css";
import { ConnectPanel } from "thesidedoor/react";

export function DevicePanel({
  url,
  windowsPort,
}: {
  url: string;
  windowsPort?: string;
}) {
  const address = new URL(url);
  const local =
    address.protocol !== "https:" ||
    ["localhost", "127.0.0.1", "[::1]"].includes(address.hostname);
  if (windowsPort && local) {
    return (
      <div className="sd-panel">
        <p>
          This workbench is running on your PC. To connect another device, give
          it a private HTTPS address.
        </p>
        <ol>
          <li>
            Install Tailscale on the PC and the other device and sign in to the
            same network.
          </li>
          <li>
            In Windows PowerShell, run{" "}
            <code>{`tailscale serve --bg http://127.0.0.1:${windowsPort}`}</code>
            .
          </li>
          <li>
            Set the Windows user environment variable <code>PAPERNOOK_URL</code>{" "}
            to the HTTPS address printed by Tailscale. Stop and reopen
            PaperDesk, then scan the QR code here.
          </li>
        </ol>
        <p>
          You can also use an HTTPS reverse proxy on your own network.{" "}
          <a
            href="https://tailscale.com/docs/reference/tailscale-cli/serve"
            target="_blank"
            rel="noopener noreferrer"
          >
            Tailscale Serve instructions
          </a>
        </p>
      </div>
    );
  }
  return (
    <ConnectPanel
      appName={windowsPort ? "PaperDesk" : "papernook"}
      url={url}
      port={windowsPort || "3000"}
    />
  );
}
