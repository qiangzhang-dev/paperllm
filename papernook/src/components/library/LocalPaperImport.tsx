"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import styles from "./AddPaperBox.module.css";

export function LocalPaperImport() {
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [body, setBody] = useState("");
  const [link, setLink] = useState("");
  const router = useRouter();
  async function importLink() {
    if (pending.current || !link.trim()) return;
    pending.current = true;
    setBusy(true);
    setMessage("正在读取公开链接…");
    try {
      const response = await fetch("/api/v1/local-import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: link.trim() }),
      });
      const result = await response.json();
      if (!response.ok) throw Error(result.error || "链接导入失败");
      setMessage(result.reused ? "书架已有这篇文献" : "已导入到书架");
      setLink("");
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "链接导入失败");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function submit(files: File[]) {
    if (pending.current || !files.length) return;
    pending.current = true;
    setBusy(true);
    let added = 0,
      reused = 0;
    const errors: string[] = [];
    try {
      for (const [i, file] of files.entries()) {
        setMessage(`正在导入 ${i + 1}/${files.length} · ${file.name}`);
        try {
          const response = await fetch(
            "/api/v1/local-import?name=" + encodeURIComponent(file.name),
            { method: "POST", body: file },
          );
          const outcome = await response.json();
          if (!response.ok) throw new Error(outcome.error || "导入失败");
          if (outcome.reused) reused++;
          else added++;
        } catch (error) {
          errors.push(
            file.name +
              "：" +
              (error instanceof Error ? error.message : "导入失败"),
          );
        }
      }
      setMessage(
        [
          `已导入 ${added} 篇`,
          ...(reused ? [`已有 ${reused} 篇`] : []),
          ...errors,
        ].join(" · "),
      );
      if (!errors.length) setBody("");
      router.refresh();
    } finally {
      pending.current = false;
      setBusy(false);
      if (picker.current) picker.current.value = "";
    }
  }
  return (
    <section
      className={styles.localImport}
      aria-label="本地导入"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length) {
          event.preventDefault();
          void submit(Array.from(event.dataTransfer.files));
        }
      }}
    >
      <input
        ref={picker}
        type="file"
        hidden
        multiple
        accept=".pdf,.txt,.md,.markdown"
        onChange={(event) => void submit(Array.from(event.target.files || []))}
      />
      <button
        type="button"
        className={styles.button}
        disabled={busy}
        onClick={() => picker.current?.click()}
      >
        导入本地文件
      </button>
      <span>可拖入多份 PDF、TXT 或 Markdown</span>
      <details>
        <summary>导入公开网页或文本直链</summary>
        <input
          aria-label="公开网页链接"
          type="url"
          value={link}
          onChange={(e) => setLink(e.target.value)}
        />
        <button
          type="button"
          disabled={busy || !link.trim()}
          onClick={() => void importLink()}
        >
          导入到书架
        </button>
      </details>
      <details>
        <summary>粘贴文本</summary>
        <textarea
          aria-label="要导入的文本"
          rows={5}
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
        <button
          type="button"
          disabled={!body.trim() || busy}
          onClick={() =>
            void submit([
              new File([body], "粘贴的文本.txt", { type: "text/plain" }),
            ])
          }
        >
          保存到书架
        </button>
      </details>
      {message && <output aria-live="polite">{message}</output>}
    </section>
  );
}
