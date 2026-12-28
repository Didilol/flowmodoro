// Launch screen, in the spirit of an Adobe splash: a large dark card with the logo, a line
// of text, "Iniciando…" and the version on the left, and the art on the right. The mascot
// rises from behind the bar, rests its paws on the edge, the sprout grows and it blinks;
// the bar's progress line fills up as the loading indicator. Then the card turns into the
// box ("O que vamos fazer agora?"), or flies down to the bar when a task is waiting.
//
// The card is bigger than the box window, so the core makes that window bigger for the
// launch (claim_splash) and puts it back afterwards (splash_fit, splash_done).
//
// To replace the art with an After Effects animation, export it with Bodymovin to
// public/splash/abertura.json: a 680×425 composition at 24 fps covering the whole card, logo
// and text included. Only "Iniciando…" and the version stay on top, so the version is always
// right; leave the bottom-left corner clear for them. The "abertura" comp built by the
// templates script (identidade/templates, kept out of git) is this same scene, ready to edit.

import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import logoSvg from "./assets/focora-horizontal-escuro.svg?raw";

export type SplashTarget = "box" | "bar";

const CARD_W = 680;
const CARD_H = 425;
const MARGIN = 48; // room around the card for its shadow
// The box window (ENTRY_W, ENTRY_H in lib.rs) and its padding (.entry-body).
const BOX_WINDOW_W = 560;
const BOX_WINDOW_H = 460;
const BOX_PAD = 24;

const LOTTIE_URL = "/splash/abertura.json";
const SCENE_MS = 2500; // the CSS art, hold included (see the delays in styles.css)
const LOTTIE_MAX_MS = 6000; // a file that never ends still lets the app open
const STILL_MS = 900; // reduced motion: the card just shows for a moment
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

// The mascot from the brand kit (identidade/kit/mascote/mascote-trabalha.svg), drawn in its
// 200×200 frame and placed on the card with MASCOT. The body is clipped just below the
// bar's top edge so it can rise from behind it; the paws are drawn in front of the bar.
const MASCOT = "translate(470 300) scale(1.35) translate(-100 -160)";
const SCENE_SVG = `<svg class="sp-scene" viewBox="0 0 ${CARD_W} ${CARD_H}" aria-hidden="true">
  <defs><clipPath id="sp-behind"><rect width="${CARD_W}" height="330"/></clipPath></defs>
  <circle class="sp-halo" cx="470" cy="236" r="165" fill="#222e2c"/>
  <circle class="sp-orbit" cx="470" cy="236" r="212" fill="none" stroke="#26332f" stroke-width="1.5"/>
  <circle class="sp-ring" cx="470" cy="300" r="110" fill="none" stroke="#5dbab0" stroke-width="2"/>
  <circle class="sp-ring two" cx="470" cy="300" r="110" fill="none" stroke="#5dbab0" stroke-width="2"/>
  <g clip-path="url(#sp-behind)">
    <g transform="${MASCOT}">
      <g class="sp-rise">
        <path fill="#5DBAB0" d="M40.144 164.8 C42.1 91.252 63.784 64 100 64 C136.216 64 157.9 91.252 159.856 164.8 C159.856 188.4 40.144 188.4 40.144 164.8 Z"/>
        <path class="sp-leaf right" fill="#8FD18A" d="M102 70 A18 18 0 0 1 124 48 A18 18 0 0 1 102 70 Z"/>
        <path class="sp-leaf left" fill="#8FD18A" d="M98 70 A15 15 0 0 0 79 51 A15 15 0 0 0 98 70 Z"/>
        <ellipse cx="68" cy="130" rx="8" ry="5" fill="#F39A8A"/>
        <ellipse cx="132" cy="130" rx="8" ry="5" fill="#F39A8A"/>
        <g class="sp-eyes">
          <ellipse cx="82" cy="114" rx="8" ry="10" fill="#18201F"/>
          <ellipse cx="118" cy="114" rx="8" ry="10" fill="#18201F"/>
          <circle cx="84.5" cy="110" r="2.6" fill="#fff"/>
          <circle cx="120.5" cy="110" r="2.6" fill="#fff"/>
        </g>
        <path d="M95 129 Q100 133 105 129" fill="none" stroke="#18201F" stroke-width="3" stroke-linecap="round"/>
      </g>
    </g>
  </g>
  <g class="sp-bar">
    <rect x="350" y="300" width="380" height="64" rx="20" fill="#26312f" stroke="#3a4846" stroke-width="1.5"/>
    <rect x="372" y="317" width="132" height="10" rx="5" fill="#3a4846"/>
    <rect x="372" y="334" width="46" height="8" rx="4" fill="#33403e"/>
    <rect x="566" y="318" width="28" height="28" rx="9" fill="#33403e"/>
    <rect x="602" y="318" width="28" height="28" rx="9" fill="#33403e"/>
    <rect x="638" y="318" width="28" height="28" rx="9" fill="#33403e"/>
    <rect x="372" y="353" width="320" height="3" rx="1.5" fill="#33403e"/>
    <rect class="sp-load" x="372" y="353" width="320" height="3" rx="1.5" fill="#5dbab0"/>
  </g>
  <g transform="${MASCOT}">
    <rect class="sp-paw" x="60" y="152" width="26" height="18" rx="9" fill="#5DBAB0" stroke="#2B776F" stroke-width="2.5"/>
    <rect class="sp-paw two" x="114" y="152" width="26" height="18" rx="9" fill="#5DBAB0" stroke="#2B776F" stroke-width="2.5"/>
  </g>
</svg>`;

function build(): { root: HTMLElement; card: HTMLElement; stage: HTMLElement; version: HTMLElement } {
  const root = document.createElement("div");
  root.className = "splash";
  root.innerHTML = `
    <div class="sp-card">
      <div class="sp-stage">
        <div class="sp-art">${SCENE_SVG}</div>
        <div class="sp-brand">
          <div class="sp-logo">${logoSvg}</div>
          <p class="sp-tag"><span>Uma tarefa por vez.</span><span>Um passo de cada vez.</span></p>
        </div>
        <div class="sp-foot">
          <span class="sp-status">Acordando o mascote…</span>
          <span class="sp-legal"><span class="sp-version"></span>© 2026 Diogenes Gonçalves</span>
        </div>
      </div>
    </div>`;
  // The kit file is used as is: its paths are the leaves, the anchor and the name, in that order.
  const [leaves, anchor, name] = root.querySelectorAll<SVGPathElement>(".sp-logo path");
  leaves?.classList.add("sp-logo-leaves");
  anchor?.classList.add("sp-logo-anchor");
  name?.classList.add("sp-logo-name");
  root.querySelector(".sp-logo svg")?.removeAttribute("aria-labelledby");
  root.querySelector(".sp-logo title")?.remove();
  return {
    root,
    card: root.querySelector<HTMLElement>(".sp-card")!,
    stage: root.querySelector<HTMLElement>(".sp-stage")!,
    version: root.querySelector<HTMLElement>(".sp-version")!,
  };
}

/** The whole card shrinks a little when the screen is too small for it. */
function fit(card: HTMLElement, stage: HTMLElement) {
  const k = Math.min(1, (innerWidth - MARGIN) / CARD_W, (innerHeight - MARGIN) / CARD_H);
  card.style.width = `${Math.round(CARD_W * k)}px`;
  card.style.height = `${Math.round(CARD_H * k)}px`;
  stage.style.setProperty("--k", String(k));
}

async function lottieData(): Promise<unknown> {
  // A missing file may come back as the app's index page, which isn't JSON.
  return fetch(LOTTIE_URL)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
}

/** Plays the art: the After Effects file when there is one, otherwise the CSS scene. */
async function playArt(stage: HTMLElement): Promise<void> {
  const data = reduced ? null : await lottieData();
  if (data) {
    const art = stage.querySelector<HTMLElement>(".sp-art")!;
    try {
      const { default: lottie } = await import("lottie-web/build/player/lottie_light");
      art.replaceChildren();
      stage.classList.add("lottie");
      const anim = lottie.loadAnimation({ container: art, renderer: "svg", loop: false, autoplay: true, animationData: data });
      await Promise.race([new Promise<void>((done) => anim.addEventListener("complete", () => done())), wait(LOTTIE_MAX_MS)]);
      return;
    } catch {
      stage.classList.remove("lottie");
      art.innerHTML = SCENE_SVG;
    }
  }
  stage.classList.add("play");
  await wait(reduced ? STILL_MS : SCENE_MS);
}

/** Any key or click skips ahead. In the box, the key still lands in the text field. */
function skipped(target: SplashTarget): Promise<void> {
  return new Promise((done) => {
    const skip = (e: Event) => {
      if (target === "bar" && e instanceof KeyboardEvent) e.preventDefault();
      removeEventListener("keydown", skip, true);
      removeEventListener("pointerdown", skip, true);
      done();
    };
    addEventListener("keydown", skip, true);
    addEventListener("pointerdown", skip, true);
  });
}

/** Web animations stall in a hidden window; never wait on one for longer than it lasts. */
const finished = (a: Animation, ms: number) => Promise.race([a.finished.then(() => {}), wait(ms + 150)]);

/** Resolves once the window has its box size again (or soon after, if it never says so). */
function boxWindow(): Promise<void> {
  return new Promise((done) => {
    const late = setTimeout(done, 300);
    addEventListener(
      "resize",
      () => {
        clearTimeout(late);
        setTimeout(done, 40); // a beat for the page to lay out at the new size
      },
      { once: true },
    );
    invoke("splash_fit");
  });
}

export async function playSplash(box: HTMLElement, target: SplashTarget): Promise<void> {
  const { root, card, stage, version } = build();
  fit(card, stage);
  box.classList.add("behind");
  document.body.append(root);
  getVersion()
    .then((v) => (version.textContent = `Versão ${v} · `))
    .catch(() => {});

  await Promise.race([playArt(stage), skipped(target)]);

  if (target === "bar") {
    // Down and to the right, where the bar lives.
    const ms = reduced ? 0 : 460;
    const fly = card.animate(
      [
        { transform: "none", opacity: 1 },
        { transform: "translate(260px, 200px) scale(0.12)", opacity: 0 },
      ],
      { duration: ms, easing: "cubic-bezier(0.55, 0, 0.75, 0)", fill: "forwards" },
    );
    await finished(fly, ms);
    await invoke("splash_done");
  } else {
    // The card shrinks to the size of the box and dissolves; the window goes back to the
    // box's size while nothing shows, then the box appears where the card was.
    const look = getComputedStyle(box);
    const w = BOX_WINDOW_W - 2 * BOX_PAD;
    box.style.width = `${w}px`;
    const h = Math.min(box.offsetHeight, BOX_WINDOW_H - 2 * BOX_PAD);
    box.style.width = "";
    const ms = reduced ? 0 : 420;
    stage.animate([{ opacity: 1 }, { opacity: 0 }], { duration: ms * 0.4, fill: "forwards" });
    const shrink = card.animate(
      [
        { width: card.style.width, height: card.style.height, opacity: 1 },
        { opacity: 1, offset: 0.55 },
        {
          width: `${w}px`,
          height: `${h}px`,
          borderRadius: look.borderRadius,
          backgroundColor: look.backgroundColor,
          borderColor: look.borderTopColor,
          opacity: 0,
        },
      ],
      { duration: ms, easing: "cubic-bezier(0.3, 0.7, 0.2, 1)", fill: "forwards" },
    );
    await finished(shrink, ms);
    await boxWindow();
    root.remove();
    box.classList.remove("behind");
    await finished(
      box.animate([{ opacity: 0, transform: "scale(0.98)" }, { opacity: 1, transform: "none" }], {
        duration: reduced ? 0 : 200,
        easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      }),
      200,
    );
  }
  root.remove();
  box.classList.remove("behind");
}
