// The mascot: body doubling without anyone watching. It never asks for anything;
// it just works alongside and reacts to what happens.
//
// Two ways to draw it. The After Effects animations (public/mascote/*.json, one Lottie file
// per state, see MASCOTE-ANIMACAO.md) when they are there, and otherwise the placeholder
// below, an SVG whose states are CSS classes.

import type { AnimationItem, LottiePlayer } from "lottie-web";

/** Loops: the mascot stays in these until something changes. */
export type BaseState = "work" | "flow" | "idle";
/** One-shots and holds layered on top of the base. */
export type Moment = "cheer" | "look" | "finish" | "inhale" | "exhale";

interface Player {
  setBase(state: BaseState): void;
  /** Off: hidden and fully idle (no timers either). */
  setEnabled(on: boolean): void;
  /** A moment that ends by itself (cheer, look, finish). */
  play(moment: Moment): void;
  /** A moment that lasts until released or replaced (breathing). */
  hold(moment: Moment): void;
  release(): void;
}

/** Picks the After Effects mascot when its files are there. Calls made while the files load
 *  are applied as soon as they have. */
export class Mascot implements Player {
  private player: Player | null = null;
  private queue: ((p: Player) => void)[] = [];

  constructor(root: HTMLElement, withPaws: boolean) {
    root.classList.add("mascot");
    root.addEventListener("click", () => this.play("cheer"));
    loadLibrary().then((lib) => {
      this.player = lib ? new LottieMascot(root, withPaws, lib) : new SvgMascot(root, withPaws);
      for (const call of this.queue.splice(0)) call(this.player);
    });
  }

  private call(f: (p: Player) => void) {
    if (this.player) f(this.player);
    else this.queue.push(f);
  }

  setBase(state: BaseState) { this.call((p) => p.setBase(state)); }
  setEnabled(on: boolean) { this.call((p) => p.setEnabled(on)); }
  play(moment: Moment) { this.call((p) => p.play(moment)); }
  hold(moment: Moment) { this.call((p) => p.hold(moment)); }
  release() { this.call((p) => p.release()); }
}

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const between = (min: number, max: number) => min + Math.random() * (max - min);

// ---------- After Effects (Lottie) ----------

/** The comps, named as the files the app looks for. Only "trabalhando" is required. The
 *  "-flow" ones are optional versions with the headphones on. */
const CLIPS = [
  "trabalhando", "piscar", "flow-entrar", "flow", "comemorar", "olhar", "respirar", "terminar",
  "comemorar-flow", "olhar-flow",
] as const;
type Clip = (typeof CLIPS)[number];

const MOMENT_CLIP: Partial<Record<Moment, Clip>> = { cheer: "comemorar", look: "olhar", finish: "terminar" };
const VARY_MS: [number, number] = [8000, 15000]; // a variation of the resting pose now and then
const BLINK_MS: [number, number] = [4000, 8000];
const INHALE_S = 4; // respirar.json: 0–4 s breathe in, then out until the end

type Library = { lottie: LottiePlayer; files: Map<Clip, string> };
let library: Promise<Library | null> | undefined;

/** Loads the player and every file once per window. Null when there is no "trabalhando". */
function loadLibrary(): Promise<Library | null> {
  library ??= (async () => {
    const texts = await Promise.all(
      CLIPS.map((name) =>
        fetch(`/mascote/${name}.json`)
          .then((r) => (r.ok ? r.text() : null))
          .catch(() => null),
      ),
    );
    const files = new Map<Clip, string>();
    CLIPS.forEach((name, i) => {
      const text = texts[i];
      try {
        // A missing file may come back as the app's index page, which isn't JSON.
        if (text && JSON.parse(text).layers) files.set(name, text);
      } catch {}
    });
    if (!files.has("trabalhando")) return null;
    try {
      const { default: lottie } = await import("lottie-web/build/player/lottie_light");
      return { lottie, files };
    } catch {
      return null;
    }
  })();
  return library;
}

type Loaded = { anim: AnimationItem; frames: number; fps: number; parts: HTMLElement[] };

/** Mascots whose box re-rendered away; their animations are freed when the next one starts. */
const live = new Set<LottieMascot>();

/**
 * The resting pose is frame 0 of "trabalhando" (or of "flow"), held still: nothing loops, so it
 * costs nothing while you work. Now and then it plays that file once (a variation) or "piscar",
 * and every moment starts and ends on that same pose (MASCOTE-ANIMACAO.md, section 2).
 *
 * On the bar, the layer named ".patas" is moved to a second drawing in front of the bar, and
 * everything else stays behind it, so the body hides behind the bar with the paws on its edge.
 */
class LottieMascot implements Player {
  private clips = new Map<Clip, Loaded>();
  private shown: Clip | null = null;
  private base: BaseState = "idle";
  private moment: Moment | null = null;
  private enabled = true;
  /** Something is playing; the next step runs when it completes. */
  private busy = false;
  private after: (() => void) | null = null;
  private varyTimer: number | undefined;
  private blinkTimer: number | undefined;
  private back: HTMLElement;
  private front: HTMLElement | null;

  constructor(private root: HTMLElement, withPaws: boolean, private lib: Library) {
    for (const m of live) if (!m.root.isConnected) m.destroy();
    live.add(this);
    root.classList.add("m-lottie");
    this.back = stage("m-back");
    this.front = withPaws ? stage("m-front") : null;
    root.replaceChildren(this.back, ...(this.front ? [this.front] : []));
    this.rest();
  }

  setBase(state: BaseState) {
    if (state === this.base) return;
    const wasFlow = this.base === "flow";
    this.base = state;
    this.stopAmbient();
    // A moment comes back to the new base by itself when it ends.
    if (!this.enabled || this.moment) return;
    if (state === "flow" && !wasFlow) this.toBase();
    else this.rest();
  }

  setEnabled(on: boolean) {
    if (on === this.enabled) return;
    this.enabled = on;
    this.root.hidden = !on;
    this.moment = null;
    this.stopAmbient();
    if (on) this.rest();
    else this.current()?.anim.pause();
  }

  play(moment: Moment) {
    if (!this.enabled) return;
    const clip = MOMENT_CLIP[moment];
    if (!clip || !this.lib.files.has(clip)) return;
    if (reduced) {
      // Only the pose that stays matters with reduced motion.
      if (moment === "finish") {
        this.moment = moment;
        this.still(clip, -1);
      }
      return;
    }
    this.moment = moment;
    this.stopAmbient();
    // In flow, the version with headphones when there is one; without it they come off for
    // the moment and go back on after.
    const withPhones = this.base === "flow" && this.lib.files.has(`${clip}-flow` as Clip);
    const back = withPhones ? () => ((this.moment = null), this.rest()) : () => this.toBase();
    // "terminar" stays on its last frame; the others come back to the resting pose.
    this.run(withPhones ? (`${clip}-flow` as Clip) : clip, 0, null, moment === "finish" ? () => {} : back);
  }

  hold(moment: Moment) {
    if (moment !== "inhale" && moment !== "exhale") return this.play(moment);
    if (!this.enabled || !this.lib.files.has("respirar")) return;
    this.moment = moment;
    this.stopAmbient();
    if (reduced) return void this.still("respirar", 0);
    const c = this.clip("respirar")!;
    const turn = Math.min(c.frames, Math.round(INHALE_S * c.fps));
    // Each half stops on its last frame, and the last frame of the file is its first.
    if (moment === "inhale") this.run("respirar", 0, turn, () => {});
    else this.run("respirar", turn, c.frames, () => {});
  }

  release() {
    if (!this.moment) return;
    if (this.enabled) this.toBase();
    else this.moment = null;
  }

  /** Back to the base: in flow the headphones go back on, otherwise straight to the pose. */
  private toBase() {
    this.moment = null;
    if (this.base === "flow" && !reduced && this.lib.files.has("flow-entrar")) {
      this.run("flow-entrar", 0, null, () => this.rest());
    } else {
      this.rest();
    }
  }

  /** The resting pose of the base, held still, with the occasional variation and blink. */
  private rest() {
    this.busy = false;
    this.after = null;
    if (!this.enabled) return;
    if (!(this.base === "flow" && this.still("flow", 0))) this.still("trabalhando", 0);
    this.ambient();
  }

  private resting() {
    return this.enabled && !this.busy && !this.moment && this.root.isConnected;
  }

  /** Arms the timers that aren't running. Each one re-arms itself after it plays. */
  private ambient() {
    if (!this.enabled || reduced) return;
    if (this.varyTimer === undefined && this.base !== "idle") {
      this.varyTimer = window.setTimeout(() => {
        this.varyTimer = undefined;
        if (!this.root.isConnected) return this.destroy();
        const clip = this.base === "flow" && this.lib.files.has("flow") ? "flow" : "trabalhando";
        if (this.resting() && this.base !== "idle") this.run(clip, 0, null, () => this.rest());
        else this.ambient();
      }, between(...VARY_MS));
    }
    // "piscar" has no headphones, so in flow the blink is the one inside "flow".
    if (this.blinkTimer === undefined && this.base !== "flow" && this.lib.files.has("piscar")) {
      this.blinkTimer = window.setTimeout(() => {
        this.blinkTimer = undefined;
        if (!this.root.isConnected) return this.destroy();
        if (this.resting() && this.base !== "flow") this.run("piscar", 0, null, () => this.rest());
        else this.ambient();
      }, between(...BLINK_MS));
    }
  }

  private stopAmbient() {
    clearTimeout(this.varyTimer);
    clearTimeout(this.blinkTimer);
    this.varyTimer = this.blinkTimer = undefined;
  }

  private current() {
    return this.shown ? this.clips.get(this.shown) : undefined;
  }

  /** Shows one frame of a clip (negative counts from the end). False if there's no such file. */
  private still(name: Clip, frame: number) {
    const c = this.show(name);
    if (!c) return false;
    c.anim.setSegment(0, c.frames);
    c.anim.goToAndStop(frame < 0 ? c.frames + frame : frame, true);
    return true;
  }

  /** Plays frames from…to (null: to the end), then runs `after`. */
  private run(name: Clip, from: number, to: number | null, after: () => void) {
    const c = this.show(name);
    if (!c) return after();
    this.busy = true;
    this.after = after;
    c.anim.playSegments([from, to ?? c.frames], true);
  }

  private done(name: Clip) {
    if (name !== this.shown || !this.busy) return;
    const after = this.after;
    this.busy = false;
    this.after = null;
    after?.();
  }

  /** Makes a clip the visible one. Both changes land in the same frame, so nothing flickers. */
  private show(name: Clip) {
    const c = this.clip(name);
    if (!c) return null;
    if (this.shown !== name) {
      for (const el of c.parts) el.hidden = false;
      const old = this.current();
      if (old) {
        old.anim.pause();
        for (const el of old.parts) el.hidden = true;
      }
      this.shown = name;
    }
    return c;
  }

  /** Builds a clip the first time it's needed. */
  private clip(name: Clip): Loaded | null {
    const ready = this.clips.get(name);
    if (ready) return ready;
    const text = this.lib.files.get(name);
    if (!text) return null;
    const data = JSON.parse(text);
    const holder = document.createElement("div");
    holder.hidden = true;
    this.back.append(holder);
    const anim = this.lib.lottie.loadAnimation({
      container: holder, renderer: "svg", loop: false, autoplay: false, animationData: data,
    });
    const parts = [holder];
    const paws = this.front && pawsLayer(holder);
    if (paws) {
      // Same size and viewBox as the drawing behind, so the paws land exactly where they were.
      const svg = holder.querySelector("svg")!;
      const front = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      front.setAttribute("viewBox", svg.getAttribute("viewBox") ?? `0 0 ${data.w} ${data.h}`);
      front.setAttribute("preserveAspectRatio", "xMidYMid meet");
      front.append(paws);
      const wrap = document.createElement("div");
      wrap.hidden = true;
      wrap.append(front);
      this.front!.append(wrap);
      parts.push(wrap);
    }
    anim.addEventListener("complete", () => this.done(name));
    const loaded = { anim, frames: data.op - data.ip, fps: data.fr, parts };
    this.clips.set(name, loaded);
    return loaded;
  }

  private destroy() {
    this.stopAmbient();
    for (const c of this.clips.values()) c.anim.destroy();
    this.clips.clear();
    live.delete(this);
  }
}

function stage(cls: string) {
  const el = document.createElement("div");
  el.className = `m-stage ${cls}`;
  return el;
}

/** The ".patas" layer (Bodymovin turns that name into a class), as the element that sits
 *  directly in the comp's group, so it keeps its own transform when moved. */
function pawsLayer(holder: HTMLElement): Element | null {
  const paws = holder.querySelector(".patas");
  const comp = holder.querySelector("svg > g");
  if (!paws || !comp) return null;
  return [...comp.children].find((layer) => layer.contains(paws)) ?? null;
}

// ---------- placeholder (SVG + CSS) ----------

const BODY = `
<svg class="m-body" viewBox="0 -8 64 68" aria-hidden="true">
  <g class="m-sprout">
    <path d="M33 7 A7 7 0 0 1 41 -1 A7 7 0 0 1 33 7 Z" fill="var(--m-leaf)" />
    <path d="M31 7 A6 6 0 0 0 24.5 0.5 A6 6 0 0 0 31 7 Z" fill="var(--m-leaf)" />
  </g>
  <path class="m-shape" d="M6 52 V32 C6 15 18 6 32 6 C46 6 58 15 58 32 V52 C58 62.7 6 62.7 6 52 Z" fill="var(--m-fill)" />
  <ellipse cx="32" cy="48" rx="17" ry="10" fill="#fff" opacity="0.14" />
  <g class="m-phones">
    <path d="M9 31 C9 9 55 9 55 31" fill="none" stroke="var(--m-phones)" stroke-width="3.4" stroke-linecap="round" />
    <rect x="3.5" y="25" width="8" height="13" rx="4" fill="var(--m-phones)" />
    <rect x="52.5" y="25" width="8" height="13" rx="4" fill="var(--m-phones)" />
  </g>
  <g class="m-eyes">
    <g class="m-pupils">
      <ellipse cx="23" cy="30" rx="3.4" ry="4.2" fill="var(--m-ink)" />
      <ellipse cx="41" cy="30" rx="3.4" ry="4.2" fill="var(--m-ink)" />
      <circle cx="24.2" cy="28.4" r="1.1" fill="#fff" />
      <circle cx="42.2" cy="28.4" r="1.1" fill="#fff" />
    </g>
  </g>
  <g class="m-happy" fill="none" stroke="var(--m-ink)" stroke-width="2.4" stroke-linecap="round">
    <path d="M19 31.5 Q23 26 27 31.5" />
    <path d="M37 31.5 Q41 26 45 31.5" />
  </g>
  <circle cx="16.5" cy="38" r="3.2" fill="var(--m-cheek)" />
  <circle cx="47.5" cy="38" r="3.2" fill="var(--m-cheek)" />
  <path class="m-mouth" d="M29 38.5 Q32 41 35 38.5" fill="none" stroke="var(--m-ink)" stroke-width="2" stroke-linecap="round" />
  <path class="m-mouth-open" d="M28 37.5 Q32 45 36 37.5 Z" fill="var(--m-ink)" />
</svg>`;

/** In the bar the paws rest on its top edge, in front of it, while the body hides behind. */
const PAWS = `
<svg class="m-paws" viewBox="0 0 64 10" aria-hidden="true">
  <rect x="13" y="0.5" width="13" height="8.5" rx="4.25" fill="var(--m-fill)" stroke="var(--m-edge)" stroke-width="1" />
  <rect x="38" y="0.5" width="13" height="8.5" rx="4.25" fill="var(--m-fill)" stroke="var(--m-edge)" stroke-width="1" />
</svg>`;

const ONE_SHOT_MS: Partial<Record<Moment, number>> = { cheer: 1100, look: 3000, finish: 2400 };
const MOMENTS: Moment[] = ["cheer", "look", "finish", "inhale", "exhale"];

/** Each state is a CSS class on the root. */
class SvgMascot implements Player {
  private base: BaseState = "idle";
  private moment: Moment | null = null;
  private timer: number | undefined;
  private blinkTimer: number | undefined;
  private enabled = true;

  constructor(private root: HTMLElement, withPaws: boolean) {
    root.classList.add("m-idle");
    root.innerHTML = BODY + (withPaws ? PAWS : "");
    this.scheduleBlink();
  }

  setBase(state: BaseState) {
    if (state === this.base) return;
    this.root.classList.replace(`m-${this.base}`, `m-${state}`);
    this.base = state;
  }

  setEnabled(on: boolean) {
    if (on === this.enabled) return;
    this.enabled = on;
    this.root.hidden = !on;
    this.release();
    clearTimeout(this.blinkTimer);
    if (on) this.scheduleBlink();
  }

  play(moment: Moment) {
    if (!this.enabled) return;
    this.set(moment);
    const ms = ONE_SHOT_MS[moment];
    if (ms) this.timer = window.setTimeout(() => this.release(), ms);
  }

  hold(moment: Moment) {
    if (!this.enabled) return;
    this.set(moment);
  }

  release() {
    clearTimeout(this.timer);
    this.moment = null;
    this.root.classList.remove(...MOMENTS.map((m) => `m-${m}`));
  }

  private set(moment: Moment) {
    this.release();
    this.moment = moment;
    // Restart the animation even when the same moment repeats.
    void this.root.offsetWidth;
    this.root.classList.add(`m-${moment}`);
  }

  /** Slow, irregular blinks: alive, but nothing to look at. */
  private scheduleBlink() {
    this.blinkTimer = window.setTimeout(() => {
      // The box re-renders often; a mascot that left the page stops blinking.
      if (!this.root.isConnected || !this.enabled) return;
      if (!this.moment) {
        this.root.classList.add("m-blink");
        window.setTimeout(() => this.root.classList.remove("m-blink"), 160);
      }
      this.scheduleBlink();
    }, 3500 + Math.random() * 4500);
  }
}
