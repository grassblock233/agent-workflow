import type { PointerEvent as ReactPointerEvent } from "react";

export function startSortDrag(
  event: ReactPointerEvent<HTMLButtonElement>,
  move: (to: number) => void,
  vertical = false,
) {
  if (!event.isPrimary || event.button !== 0) return;
  const { pointerId } = event;
  const position = vertical ? 'clientY' : 'clientX';
  const scroll = vertical ? 'scrollTop' : 'scrollLeft';
  const leading = vertical ? 'top' : 'left';
  const trailing = vertical ? 'bottom' : 'right';
  const start = event[position];
  const button: HTMLButtonElement = event.currentTarget;
  const selector = vertical ? ".studio-workflow-row" : ".studio-tab";
  const tab = button.closest<HTMLElement>(selector);
  const bar = tab?.parentElement;
  const scroller = vertical ? bar?.closest<HTMLElement>(".studio-nav") : bar;
  if (!tab || !bar || !scroller) return;

  const tabs = Array.from(bar.querySelectorAll<HTMLElement>(selector));
  if (tabs.length < 2) return;
  const from = tabs.indexOf(tab);
  const boxes = tabs.map((item) => item.getBoundingClientRect());
  const origin = boxes[from];
  const stride = origin[trailing] - origin[leading] + boxes[1][leading] - boxes[0][trailing];
  const initialScroll = scroller[scroll];
  const controller = new AbortController();
  const { signal } = controller;
  let pointer = start;
  let to = from;
  let dragging = false;
  let frame = 0;

  // Preview with transforms so the captured button stays mounted until release.
  const preview = () => {
    const bounds = scroller.getBoundingClientRect();
    const speed = pointer < bounds[leading] + 28 ? -10 : pointer > bounds[trailing] - 28 ? 10 : 0;
    const before = scroller[scroll];
    scroller[scroll] += speed;
    const delta = pointer - start + scroller[scroll] - initialScroll;
    const offset = Math.max(
      boxes[0][leading] - origin[leading],
      Math.min(delta, boxes[boxes.length - 1][trailing] - origin[trailing]),
    );
    to = from;
    for (const [i, box] of boxes.entries()) {
      const middle = (box[leading] + box[trailing]) / 2;
      if (i < from && origin[leading] + offset < middle) to = Math.min(to, i);
      if (i > from && origin[trailing] + offset > middle) to = i;
    }
    tabs.forEach((item, i) => {
      const shift =
        i <= to && i > from ? -stride : i >= to && i < from ? stride : 0;
      item.style.transform = `translate${vertical ? "Y" : "X"}(${i === from ? offset : shift}px)`;
    });
    if (before !== scroller[scroll]) frame = requestAnimationFrame(preview);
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
        (!dragging && Math.abs(e[position] - start) < 5)
      )
        return;
      dragging = true;
      bar.classList.add("is-sorting");
      tab.classList.add("is-dragging");
      pointer = e[position];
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
