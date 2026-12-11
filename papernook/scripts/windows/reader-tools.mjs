import { FormulaDetector, pageTargets } from "./formula-detection.mjs";
import {
  captionKind,
  cropCanvas,
  figureTargets,
  imageRects,
  pointInImage,
  vectorRects,
} from "./figure-capture.mjs";

function relativePoint(event, canvas) {
  const b = canvas.getBoundingClientRect();
  const clamp = (number) => Math.max(0, Math.min(1, number));
  return {
    x: clamp((event.clientX - b.left) / b.width),
    y: clamp((event.clientY - b.top) / b.height),
  };
}

function pageCaptions(node, canvas) {
  const box = canvas.getBoundingClientRect();
  return [...node.querySelectorAll(".textLayer span")]
    .flatMap((span) => {
      const kind = captionKind(span.textContent);
      if (!kind) return [];
      const r = span.getBoundingClientRect();
      return [
        {
          x: (r.left - box.left) / box.width,
          y: (r.top - box.top) / box.height,
          w: r.width / box.width,
          h: r.height / box.height,
          kind,
        },
      ];
    })
    .slice(0, 72);
}

export function connectCapture({
  stage,
  doc,
  ops,
  preview,
  report,
  manualDone,
}) {
  const cache = new Map();
  const readyPages = new Set();
  let wanted = 1,
    active = true,
    manual = false,
    closed = false,
    running = false,
    failed = false;
  let detector, task, press, draft, hover;
  const pageNode = (n) =>
    stage.querySelector('.page[data-page-number="' + n + '"]');
  const pageCanvas = (node) => node?.querySelector(".canvasWrapper canvas");
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const excluded =
    "a,button,input,textarea,.linkAnnotation,.popupAnnotation,[data-citation],[data-reference-preview],[data-selection-ask]";

  function marker(canvas, rect, className) {
    const mark = document.createElement("div");
    mark.className = className;
    Object.assign(mark.style, {
      left: rect.x * 100 + "%",
      top: rect.y * 100 + "%",
      width: rect.w * 100 + "%",
      height: rect.h * 100 + "%",
    });
    canvas.parentElement.append(mark);
    return mark;
  }
  function show(canvas, rect, kind, page) {
    const data = cropCanvas(canvas, rect);
    if (data) preview({ url: data.dataUrl, kind, page });
  }
  function hit(event) {
    if (
      !active ||
      !(event.target instanceof Element) ||
      event.target.closest(excluded)
    )
      return null;
    const node = event.target.closest(".page[data-page-number]");
    const canvas = pageCanvas(node);
    if (!canvas || !stage.contains(node)) return null;
    const number = Number(node.dataset.pageNumber);
    const point = relativePoint(event, canvas);
    const target = cache
      .get(number)
      ?.findLast((item) => pointInImage(item.rect, point.x, point.y));
    return { canvas, number, point, target };
  }
  function clearHover() {
    hover?.remove();
    hover = null;
  }
  function clearGesture() {
    draft?.remove();
    draft = null;
    press = null;
  }
  function keyboardTargets(number, canvas) {
    const targets = cache.get(number);
    const parent = canvas?.parentElement;
    if (
      !targets ||
      !parent ||
      (parent.dataset.deskTargets === String(targets.length) &&
        parent._paperdeskCanvas === canvas)
    )
      return;
    parent
      .querySelectorAll(".paperdesk-capture-target")
      .forEach((e) => e.remove());
    parent.dataset.deskTargets = String(targets.length);
    parent._paperdeskCanvas = canvas;
    for (const [index, target] of targets.entries()) {
      const button = document.createElement("button");
      button.className = "paperdesk-capture-target";
      button.type = "button";
      button.dataset.kind = target.kind;
      button.setAttribute(
        "aria-label",
        (target.kind === "formula" ? "公式" : "图表") +
          "预览 · 第 " +
          number +
          " 页 · " +
          (index + 1),
      );
      const r = target.rect;
      Object.assign(button.style, {
        left: r.x * 100 + "%",
        top: r.y * 100 + "%",
        width: r.w * 100 + "%",
        height: r.h * 100 + "%",
      });
      button.addEventListener("click", () => {
        if (active) show(canvas, r, target.kind, number);
      });
      parent.append(button);
    }
  }
  function selectionRect(a, b) {
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      w: Math.abs(a.x - b.x),
      h: Math.abs(a.y - b.y),
    };
  }

  stage.addEventListener(
    "pointerdown",
    (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      const item = hit(event);
      if (!item || (!item.target && !manual)) return;
      press = {
        ...item,
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        manual,
      };
      if (manual) {
        event.preventDefault();
        event.stopPropagation();
        stage.setPointerCapture(event.pointerId);
        clearHover();
      }
    },
    options,
  );
  stage.addEventListener(
    "pointermove",
    (event) => {
      if (press) {
        if (press.manual) {
          const rect = selectionRect(
            press.point,
            relativePoint(event, press.canvas),
          );
          draft?.remove();
          draft = marker(press.canvas, rect, "paperdesk-capture-mark");
        }
        return;
      }
      clearHover();
      const item = hit(event);
      if (item?.target && !manual) {
        hover = marker(item.canvas, item.target.rect, "paperdesk-capture-mark");
        hover.dataset.kind = item.target.kind;
      }
    },
    options,
  );
  stage.addEventListener("pointerleave", clearHover, options);
  stage.addEventListener("pointercancel", clearGesture, options);
  stage.addEventListener(
    "pointerup",
    (event) => {
      if (!press || press.id !== event.pointerId) return;
      const start = press;
      clearGesture();
      if (start.manual) {
        if (stage.hasPointerCapture(event.pointerId))
          stage.releasePointerCapture(event.pointerId);
        const rect = selectionRect(
          start.point,
          relativePoint(event, start.canvas),
        );
        if (rect.w > 0.003 && rect.h > 0.003)
          show(start.canvas, rect, "region", start.number);
        manual = false;
        manualDone();
        event.preventDefault();
        event.stopPropagation();
      } else if (
        Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 4 &&
        !window.getSelection()?.toString()
      ) {
        const end = hit(event);
        if (end?.target === start.target)
          show(
            start.canvas,
            start.target.rect,
            start.target.kind,
            start.number,
          );
      }
    },
    options,
  );

  async function scan() {
    if (running || closed || failed || !active) return;
    const number = wanted,
      node = pageNode(number),
      visible = pageCanvas(node);
    if (!visible) return;
    if (readyPages.has(number)) {
      node.dataset.paperdeskFormulas = "ready";
      keyboardTargets(number, visible);
      return;
    }
    running = true;
    let canvas;
    try {
      const page = await doc.getPage(number);
      if (closed) return;
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({
        scale: Math.min(1152 / base.width, 2304 / base.height),
      });
      canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      task = page.render({
        canvas,
        viewport,
        background: "#fff",
        recordImages: true,
        recordOperations: true,
      });
      await task.promise;
      if (closed) return;
      let figures = imageRects(page.imageCoordinates);
      if (page.recordedBBoxes) {
        const list = await page.getOperatorList();
        figures = figureTargets(
          figures,
          vectorRects(
            page.recordedBBoxes,
            list,
            pageCaptions(node, visible),
            ops,
          ),
        );
      }
      if (closed) return;
      cache.set(number, pageTargets(figures));
      keyboardTargets(number, visible);
      detector ??= new FormulaDetector();
      const bitmap = await createImageBitmap(canvas);
      if (closed) {
        bitmap.close();
        return;
      }
      const formulas = await detector.detect(bitmap);
      if (!closed) {
        cache.set(number, pageTargets(figures, formulas));
        keyboardTargets(number, pageCanvas(pageNode(number)));
        readyPages.add(number);
        const current = pageNode(number);
        if (current) current.dataset.paperdeskFormulas = "ready";
        report("");
      }
    } catch {
      if (!closed) {
        failed = true;
        report("公式定位暂不可用");
      }
    } finally {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      task = null;
      running = false;
      if (!closed && wanted !== number) void scan();
    }
  }
  return {
    refresh(number) {
      wanted = number;
      void scan();
    },
    enabled(value) {
      active = value;
      if (!value) {
        clearHover();
        clearGesture();
      } else void scan();
    },
    manual(value) {
      manual = value;
    },
    retry() {
      failed = false;
      cache.delete(wanted);
      readyPages.delete(wanted);
      detector?.close();
      detector = null;
      void scan();
    },
    close() {
      closed = true;
      controller.abort();
      task?.cancel();
      detector?.close();
      clearHover();
      clearGesture();
      cache.clear();
      stage
        .querySelectorAll(".paperdesk-capture-target")
        .forEach((e) => e.remove());
      stage
        .querySelectorAll("[data-desk-targets]")
        .forEach((e) => delete e.dataset.deskTargets);
      stage
        .querySelectorAll("[data-paperdesk-formulas]")
        .forEach((e) => delete e.dataset.paperdeskFormulas);
    },
  };
}
