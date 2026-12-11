"use client";

import { useState, useSyncExternalStore } from "react";
import styles from "./ProfilePicker.module.css";

function subscribe(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}
const setupToken = () =>
  new URLSearchParams(window.location.hash.slice(1)).get("paperdesk-setup") ??
  "";
export function LocalOwnerSetup({ onCreated }: { onCreated(): void }) {
  const token = useSyncExternalStore(subscribe, setupToken, () => "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <main className={styles.root}>
      <div className={styles.brand}>PaperDesk</div>
      <h1 className={styles.heading}>创建本地文献库</h1>
      {token ? (
        <form
          className={styles.panel}
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy) return;
            setBusy(true);
            setError("");
            const fields = new FormData(event.currentTarget);
            try {
              const result = await fetch("/api/v1/access/claim", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  mode: "household",
                  token,
                  name: fields.get("name"),
                  password: fields.get("password"),
                }),
              });
              if (!result.ok)
                throw new Error(
                  result.status === 401 || result.status === 403
                    ? "首次设置链接已过期。请重新双击 Start-PaperDesk.cmd。"
                    : "创建失败。请检查用户名和密码后重试。",
                );
              history.replaceState(null, "", window.location.pathname);
              onCreated();
            } catch (cause) {
              setError(
                cause instanceof Error
                  ? cause.message
                  : "暂时无法连接本地服务。",
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          <label className={styles.fieldLabel}>
            管理员用户名
            <input
              className={styles.nameInput}
              name="name"
              autoComplete="username"
              required
              minLength={2}
              maxLength={31}
              pattern="[A-Za-z0-9][A-Za-z0-9\-]{1,30}"
              placeholder="例如 reader"
            />
          </label>
          <label className={styles.fieldLabel}>
            文献库密码（至少 12 个字符）
            <input
              className={styles.nameInput}
              name="password"
              type="password"
              autoComplete="new-password"
              required
              minLength={12}
            />
          </label>
          {error && (
            <p role="alert" className={styles.error}>
              {error}
            </p>
          )}
          <button className={styles.primaryBtn} disabled={busy}>
            {busy ? "正在创建…" : "创建文献库"}
          </button>
        </form>
      ) : (
        <p className={styles.accessIntro}>
          请在运行 PaperDesk 的电脑上双击 Start-PaperDesk.cmd，进入首次设置。
        </p>
      )}
    </main>
  );
}
