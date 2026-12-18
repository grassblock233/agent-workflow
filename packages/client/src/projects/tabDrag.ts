import type { PointerEvent as ReactPointerEvent } from "react";

export function startTabDrag(
  event: ReactPointerEvent<HTMLButtonElement>,
  move: (to: number) => void,
) {
  if (!event.isPrimary || event.button !== 0) return;
  const { pointerId, clientX: start } = event;
  const button: HTMLButtonElement = event.currentTarget;
  const tab = button.closest<HTMLElement>(".studio-tab");
  const bar = tab?.parentElement;
  if (!tab || !bar || bar.children.length < 2) return;

  const tabs = Array.from(bar.querySelectorAll<HTMLElement>(".studio-tab"));
  const from = tabs.indexOf(tab);
  const boxes = tabs.map((item) => item.getBoundingClientRect());
  const origin = boxes[from];
  const stride = origin.width + boxes[1].left - boxes[0].right;
  const initialScroll = bar.scrollLeft;
  const controller = new AbortController();
  const { signal } = controller;
  let x = start;
  let to = from;
  let dragging = false;
  let frame = 0;

  // Preview with transforms so the captured button stays mounted until release.
  const preview = () => {
    const bounds = bar.getBoundingClientRect();
    const speed = x < bounds.left + 28 ? -10 : x > bounds.right - 28 ? 10 : 0;
    const before = bar.scrollLeft;
    bar.scrollLeft += speed;
    const delta = x - start + bar.scrollLeft - initialScroll;
    const dx = Math.max(
      boxes[0].left - origin.left,
      Math.min(delta, boxes[boxes.length - 1].right - origin.right),
    );
    to = from;
    for (const [i, box] of boxes.entries()) {
      const middle = box.left + box.width / 2;
      if (i < from && origin.left + dx < middle) to = Math.min(to, i);
      if (i > from && origin.right + dx > middle) to = i;
    }
    tabs.forEach((item, i) => {
      const shift =
        i <= to && i > from ? -stride : i >= to && i < from ? stride : 0;
      item.style.transform = `translateX(${i === from ? dx : shift}px)`;
    });
    if (before !== bar.scrollLeft) frame = requestAnimationFrame(preview);
  };

  const finish = (commit: boolean) => {
    controller.abort();
    cancelAnimationFrame(frame);
    if (!dragging) return;
    bar.classList.remove("is-sorting");
    tab.classList.remove("is-dragging");
    tabs.forEach((item) => item.style.removeProperty("transform"));
    if (commit && to !== from) move(to);
  };

  button.setPointerCapture(pointerId);
  button.addEventListener(
    "pointermove",
    (e) => {
      if (
        e.pointerId !== pointerId ||
        (!dragging && Math.abs(e.clientX - start) < 5)
      )
        return;
      dragging = true;
      bar.classList.add("is-sorting");
      tab.classList.add("is-dragging");
      x = e.clientX;
      cancelAnimationFrame(frame);
      preview();
    },
    { signal },
  );
  button.addEventListener(
    "pointerup",
    (e) => {
      if (e.pointerId !== pointerId) return;
      if (dragging) {
        const suppress = (click: MouseEvent) => click.stopPropagation();
        button.addEventListener("click", suppress, { once: true });
        setTimeout(() => button.removeEventListener("click", suppress), 0);
      }
      finish(true);
    },
    { signal },
  );
  button.addEventListener(
    "lostpointercapture",
    (e) => {
      if (e.pointerId === pointerId) finish(false);
    },
    { signal },
  );
  window.addEventListener("blur", () => finish(false), { signal });
}
