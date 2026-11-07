/**
 * The small motions that make the island feel made rather than generated.
 *
 * Every one of these answers to something the advisor did or something that
 * changed: a tab chosen, a count moving, a card leaving, a message sent.
 * Nothing loops for decoration except the connection dot, which breathes
 * only while the connection it reports is actually up. All of it stands
 * down under prefers-reduced-motion — the stylesheet's global rule covers
 * the CSS, and `calm()` covers what is driven from here.
 *
 * main.ts rebuilds the dashboard by swapping its HTML on every render, so a
 * CSS transition alone never has a "before" to animate from. The state that
 * gives it one — where the tab highlight was, what a number used to read,
 * which page was showing — lives in this module, across renders.
 */

const calm = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ── the gliding highlight ─────────────────────────────────────────────
   Polished, satisfying, alive: the selected pill slides to the tab you
   picked, so the eye follows the change instead of re-finding it. */

const glideAt = new Map<string, { left: number; width: number }>();

function glide(group: HTMLElement, key: string): void {
  const on = group.querySelector<HTMLElement>('[aria-current="page"], [aria-current="true"]');
  if (!on) return;
  const box = group.getBoundingClientRect();
  const r = on.getBoundingClientRect();
  if (r.width === 0) return;
  const next = { left: r.left - box.left, width: r.width };
  const prev = glideAt.get(key);
  glideAt.set(key, next);

  const pill = document.createElement("span");
  pill.className = "glide";
  pill.setAttribute("aria-hidden", "true");
  group.classList.add("has-glide");
  group.prepend(pill);

  const place = (p: { left: number; width: number }): void => {
    pill.style.transform = `translateX(${p.left}px)`;
    pill.style.width = `${p.width}px`;
  };
  if (!prev || calm() || (prev.left === next.left && prev.width === next.width)) {
    place(next);
    return;
  }
  pill.style.transition = "none";
  place(prev);
  void pill.offsetWidth; // commit the old position before moving
  pill.style.transition = "";
  place(next);
}

/* ── counting numbers ──────────────────────────────────────────────────
   Alive, satisfying, polished: a count that changes rolls to its new value,
   so "4 → 5" is something you see happen rather than a digit that swapped
   while you blinked. Only when it changes; the first render just shows it. */

const lastTick = new Map<string, number>();

function tick(el: HTMLElement): void {
  const key = el.dataset.tick ?? "";
  const to = Number(el.textContent?.trim() ?? "");
  if (key === "" || !Number.isFinite(to)) return;
  const from = lastTick.get(key);
  lastTick.set(key, to);
  /* The one earned celebration (impeccable delight): the needs-you list just
     reached zero. Marked on the transition only, so an already-empty list
     does not replay it on every refresh. */
  if (key === "needs" && from !== undefined && from > 0 && to === 0) {
    el.closest(".needs")?.classList.add("celebrate");
  }
  if (from === undefined || from === to || calm()) return;
  const start = performance.now();
  const span = 520;
  el.textContent = String(from);
  el.classList.add("ticking");
  const step = (now: number): void => {
    const t = Math.min(1, (now - start) / span);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = String(Math.round(from + (to - from) * eased));
    if (t < 1) requestAnimationFrame(step);
    else el.classList.remove("ticking");
  };
  requestAnimationFrame(step);
}

/* ── arriving on a page ────────────────────────────────────────────────
   Polished, clean, alive: a short rise when the page changes — and only
   then. A data update re-renders the same page and must not twitch. */

let lastPage = "";

/** Run after every render of the open dashboard. */
export function afterRender(page: string, root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>(".nav").forEach((g) => glide(g, "nav"));
  root.querySelectorAll<HTMLElement>(".seg2").forEach((g, i) => glide(g, `seg${i}`));
  root.querySelectorAll<HTMLElement>("[data-tick]").forEach(tick);
  if (page !== lastPage) {
    if (lastPage !== "" && !calm()) root.querySelector("#dashbody")?.classList.add("enter");
    lastPage = page;
  }
}

/* ── leaving ───────────────────────────────────────────────────────────
   Satisfying, playful, alive: a decided card folds away — a small lift and
   a collapse — before the list closes over it, so the decision feels taken
   rather than the row having blinked out. Resolves when it is gone. */

export function foldAway(el: HTMLElement | null): Promise<void> {
  if (!el || calm()) return Promise.resolve();
  const h = el.getBoundingClientRect().height;
  el.style.overflow = "hidden";
  const anim = el.animate(
    [
      { opacity: 1, transform: "none", height: `${h}px` },
      { opacity: 0, transform: "translateX(14px) scale(.98)", height: `${h}px`, offset: 0.55 },
      { opacity: 0, transform: "translateX(14px) scale(.98)", height: "0px", marginTop: "0px", marginBottom: "0px", paddingTop: "0px", paddingBottom: "0px" },
    ],
    { duration: 380, easing: "cubic-bezier(.32,.72,.28,1)", fill: "forwards" },
  );
  return anim.finished.then(() => undefined, () => undefined);
}

/* ── confirming a send ─────────────────────────────────────────────────
   Satisfying, trustworthy, optimistic: the button you pressed says it
   worked, right where you are looking, for a moment. */

export function confirmOn(selector: string, label: string): void {
  const btn = document.querySelector<HTMLElement>(selector);
  if (!btn) return;
  btn.classList.add("sent");
  btn.textContent = label;
  window.setTimeout(() => btn.classList.remove("sent"), 1600);
}

/* ── refusing ──────────────────────────────────────────────────────────
   Trustworthy, satisfying: when something did not go, the control that was
   pressed says no with a small shake (4px, 300ms) while the message says
   why. Under reduced motion the message alone carries it. */

export function shakeOn(selector: string): void {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el || calm()) return;
  el.classList.remove("shake");
  void el.offsetWidth; // restart if it is already shaking
  el.classList.add("shake");
  window.setTimeout(() => el.classList.remove("shake"), 320);
}

/* ── changing theme ────────────────────────────────────────────────────
   Playful, satisfying, polished: the colours cross-fade instead of cutting,
   for exactly as long as the change takes. */

export function themeFade(): void {
  if (calm()) return;
  const root = document.documentElement;
  root.classList.add("theming");
  window.setTimeout(() => root.classList.remove("theming"), 420);
}
