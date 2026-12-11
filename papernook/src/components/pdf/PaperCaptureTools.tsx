"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { ViewerEventBus } from "./useCitationHotspots";
import styles from "./PdfReader.module.css";

interface Crop {
  url: string;
  kind: "formula" | "figure" | "region";
  page: number;
}
interface Controls {
  refresh(page: number): void;
  enabled(value: boolean): void;
  manual(value: boolean): void;
  retry(): void;
  close(): void;
}

export function PaperCaptureTools({
  stage,
  doc,
  bus,
  page,
  enabled,
  vision,
}: {
  stage: RefObject<HTMLDivElement | null>;
  doc: PDFDocumentProxy | null;
  bus: ViewerEventBus | null;
  page: number;
  enabled: boolean;
  vision: boolean;
}) {
  const controls = useRef<Controls | null>(null);
  const current = useRef({ page, enabled });
  const dialog = useRef<HTMLDialogElement>(null);
  const [crop, setCrop] = useState<Crop | null>(null);
  const [manual, setManual] = useState(false);
  const [status, setStatus] = useState("");
  useEffect(() => {
    current.current = { page, enabled };
    controls.current?.enabled(enabled);
    controls.current?.refresh(page);
  }, [page, enabled]);
  useEffect(() => {
    if (!doc || !bus || !stage.current) return;
    let disposed = false;
    const surface = stage.current;
    const url = "/paperdesk/reader-tools.mjs";
    async function connect() {
      const [adapter, { OPS }] = await Promise.all([
        import(/* webpackIgnore: true */ /* turbopackIgnore: true */ url),
        import("pdfjs-dist"),
      ]);
      if (disposed) return;
      controls.current = adapter.connectCapture({
        stage: surface,
        doc,
        ops: OPS,
        preview: setCrop,
        report: setStatus,
        manualDone: () => setManual(false),
      }) as Controls;
      controls.current.enabled(current.current.enabled);
      controls.current.refresh(current.current.page);
    }
    void connect().catch(() => {
      if (!disposed) setStatus("无法加载图表工具");
    });
    const refresh = () => controls.current?.refresh(current.current.page);
    bus.on("pagerendered", refresh);
    return () => {
      disposed = true;
      bus.off("pagerendered", refresh);
      controls.current?.close();
      controls.current = null;
    };
  }, [stage, doc, bus]);
  useEffect(() => {
    controls.current?.manual(enabled && manual);
    if (!manual) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") setManual(false);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [enabled, manual]);
  useEffect(() => {
    if (crop && !dialog.current?.open) dialog.current?.showModal();
  }, [crop]);
  const title =
    crop?.kind === "formula"
      ? "公式预览"
      : crop?.kind === "figure"
        ? "图表预览"
        : "选区预览";
  return (
    <>
      <button
        type="button"
        aria-pressed={manual && enabled}
        disabled={!doc || !enabled}
        onClick={() => setManual((value) => !value)}
      >
        {manual && enabled ? "取消框选" : "框选图表"}
      </button>
      {status && (
        <button
          type="button"
          title={status}
          onClick={() => controls.current?.retry()}
        >
          重试公式定位
        </button>
      )}
      {crop && (
        <dialog
          ref={dialog}
          className={styles.captureDialog}
          onClose={() => setCrop(null)}
          aria-label={title}
        >
          <h3>
            {title} · 第 {crop.page} 页
          </h3>
          {/* The preview is a local data URL cropped from the visible PDF canvas. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={crop.url} alt={title} />
          <div>
            <button type="button" onClick={() => dialog.current?.close()}>
              关闭
            </button>
            <button
              type="button"
              disabled={!vision}
              title={
                vision ? "将选区加入当前对话" : "请在设置中连接支持图像的模型"
              }
              onClick={() => {
                window.dispatchEvent(
                  new CustomEvent("papernook:attach", { detail: crop.url }),
                );
                dialog.current?.close();
              }}
            >
              加入对话
            </button>
          </div>
        </dialog>
      )}
    </>
  );
}
