// The overview: a look at the day, the routine and the weeks, on request. Starting anything
// from here, and every conversation, goes through the box. Texts: see TEXTOS.md.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./styles.css";
import {
  MOMENTS,
  MOMENT_LABEL,
  TREND_TEXT,
  WEEKDAYS,
  addDays,
  dayLabel,
  daysLabel,
  escapeHtml as esc,
  formatClock,
  formatHuman,
  hhmm,
  hourLabel,
  isStuck,
  type Kind,
  type Moment,
  type PlanItem,
  type PlanView,
  type RoutineInfo,
  type StateView,
  type Thought,
  type TodayItem,
  type WeekView,
} from "./shared";

type DoneStep = { text: string; kind: string; marker: string | null; ms: number };
type DoneItem = { title: string; tutorial: boolean; startedAt: number; endedAt: number; elapsedMs: number; steps: DoneStep[] };
type Overview = {
  day: { done: DoneItem[]; focusMs: number; stepsDone: number };
  thoughts: Thought[];
  plan: PlanView;
};
type Tab = "hoje" | "rotina" | "semanas";

const $ = (id: string) => document.getElementById(id)!;
const DAY = 24 * 3600 * 1000;
const MAC = navigator.userAgent.includes("Mac");
const OPEN_KEYS = MAC ? "⌥ Espaço" : "Ctrl Espaço";
$("soundKeys").textContent = MAC ? "⌥ S" : "Ctrl Alt S";
const KIND_LABEL: Record<Kind, string> = { normal: "", watch: "tutorial · assistir", practice: "tutorial · praticar", refs: "referências" };

let state: StateView | null = null;
let data: Overview | null = null;
let week: WeekView | null = null;
let tab: Tab = "hoje";
/** 0 = today, -1 = yesterday… Only the "Feito" column moves. */
let dayOffset = 0;
/** 0 = this week, -1 = last week… */
let weekOffset = 0;
let snapshotAt = 0;
/** Done items stay open across refreshes. */
const openDone = new Set<string>();
/** The task whose "Outro dia" is showing a date field. */
let picking: number | null = null;
/** The routine item being edited in the Rotina tab, and its day toggles. */
let editing: number | null = null;
let editBits = 0;
/** "Pra quando" for new tasks: days from today, or a picked date. */
let addDay: number | "other" = 0;

const startOfDay = (offset: number) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return d.getTime();
};
const clock = (ms: number) => new Date(ms).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
const short = (ms: number) => (ms < 60000 ? "<1 min" : formatHuman(ms));
const focusText = (ms: number) => (ms < 60000 ? "0 min" : formatHuman(ms));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const btn = (act: string, label: string, style = "", extra = "") =>
  `<button class="btn sm ${style}" type="button" data-act="${act}" ${extra}>${label}</button>`;
const today = () => data?.plan.today ?? "";

function dayName(offset: number) {
  if (offset === 0) return "hoje";
  if (offset === -1) return "ontem";
  return new Date(startOfDay(offset)).toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "short" });
}

const liveElapsed = () => {
  const t = state?.task;
  return t ? t.elapsedMs + (t.paused ? 0 : performance.now() - snapshotAt) : 0;
};

// ---------- Hoje ----------

function renderNow() {
  const t = state?.task;
  let html: string;
  if (t) {
    const kind = KIND_LABEL[t.step.kind];
    html = `
      <p class="eyebrow">Agora${kind ? ` · ${kind}` : ""}${t.paused ? " · pausado" : ""}</p>
      <p class="now-title">${esc(t.title)}</p>
      <p class="now-step"><span>Passo:</span> ${esc(t.step.text)}</p>
      <p class="now-time" id="nowTime">${formatClock(liveElapsed())}</p>`;
  } else {
    html = `
      <p class="eyebrow">Agora</p>
      <p class="now-title muted">Nada rolando agora.</p>
      <div class="row"><button class="btn primary" type="button" data-act="newTask">Começar algo <span class="key">${OPEN_KEYS}</span></button></div>`;
  }
  if (state?.parkedTitle) {
    const where = state.parkedPosition ? ` · parou em ${esc(state.parkedPosition)}` : "";
    html += `
      <div class="parked">
        <p class="sub">Guardada${where}</p>
        <p class="parked-title">${esc(state.parkedTitle)}</p>
        <div class="row">
          ${t ? "" : `<button class="btn" type="button" data-act="resume">Retomar</button>`}
          <button class="btn quiet" type="button" data-act="dropParked">Soltar</button>
        </div>
      </div>`;
  }
  $("now").innerHTML = html;
}

function renderDone() {
  if (!data) return;
  const { done, focusMs, stepsDone } = data.day;
  const isToday = dayOffset === 0;
  // Today's focus time includes the task still running.
  const focus = focusMs + (isToday ? liveElapsed() : 0);
  $("doneTitle").textContent = `Feito ${dayName(dayOffset)}`;
  ($("nextDay") as HTMLButtonElement).disabled = isToday;
  $("stats").innerHTML = `
    <div class="stat"><b>${done.length}</b><span>${done.length === 1 ? "tarefa" : "tarefas"}</span></div>
    <div class="stat"><b id="focusStat">${focusText(focus)}</b><span>de foco</span></div>
    <div class="stat"><b>${stepsDone}</b><span>${stepsDone === 1 ? "passo" : "passos"}</span></div>`;
  if (!done.length) {
    $("doneList").innerHTML = `<li class="empty">${isToday ? "Nada concluído ainda. O dia ainda está aquecendo." : "Nada concluído neste dia."}</li>`;
    return;
  }
  // Newest first: what you just did is what you want to see.
  $("doneList").innerHTML = [...done]
    .reverse()
    .map((d) => {
      const key = `${d.endedAt}`;
      const steps = d.steps
        .map(
          (s) => `<li><span class="step-name">${esc(s.text)}${s.marker && s.kind === "referencias" ? ` <i>(${esc(s.marker)})</i>` : ""}</span>
            <span class="dur">${short(s.ms)}</span></li>`,
        )
        .join("");
      return `<li>
        <details data-key="${key}" ${openDone.has(key) ? "open" : ""}>
          <summary>
            <span class="at">${clock(d.endedAt)}</span>
            <span class="done-title">${esc(d.title)}${d.tutorial ? ` <span class="tag">tutorial</span>` : ""}</span>
            <span class="dur">${short(d.elapsedMs)}</span>
          </summary>
          <p class="sub">${clock(d.startedAt)} → ${clock(d.endedAt)} · ${plural(d.steps.length, "passo", "passos")}</p>
          ${steps ? `<ul class="steps">${steps}</ul>` : ""}
        </details>
      </li>`;
    })
    .join("");
}

/** The date field that replaces a task's buttons after "Outro dia". */
const datePick = (p: PlanItem) => `
  <div class="item-acts open">
    <input class="field sm" type="date" data-pick="${p.id}" min="${addDays(today(), 1)}" aria-label="Pra quando?" />
    ${btn("cancelPick", "Cancelar", "quiet")}
  </div>`;

function routineRow(i: TodayItem) {
  const running = state?.task?.routineId === i.id;
  const at = i.atMin != null ? ` <span class="at-hint">~${hourLabel(i.atMin)}</span>` : "";
  let sub = "";
  let acts = "";
  if (i.status === "feito") {
    sub = i.elapsedMs != null ? `feito · ${short(i.elapsedMs)}` : `feito às ${clock(i.at ?? Date.now())} · ${btn("unmark", "desfazer", "link", `data-id="${i.id}"`)}`;
  } else if (i.status === "hoje_nao") {
    sub = `hoje não · ${btn("unmark", "desfazer", "link", `data-id="${i.id}"`)}`;
  } else if (running) {
    sub = "agora";
  } else {
    acts = `<div class="item-acts">
      ${btn("startRoutine", "Começar", "", `data-id="${i.id}"`)}
      ${btn("markDone", "Já fiz", "", `data-id="${i.id}"`)}
      ${btn("markSkip", "Hoje não", "quiet", `data-id="${i.id}"`)}
    </div>`;
  }
  const cls = i.status ? `r-${i.status}` : running ? "r-now" : "";
  return `<li class="${cls}">
    <span class="check" aria-hidden="true"></span>
    <div class="item-text"><span>${esc(i.text)}${at}</span>${sub ? `<span class="sub">${sub}</span>` : ""}</div>
    ${acts}
  </li>`;
}

function taskRow(p: PlanItem, kind: "before" | "today" | "later") {
  const subs = [
    kind === "today" ? "" : dayLabel(p.day, today()),
    p.postponed ? `adiada ${p.postponed}x` : "",
    p.firstStep ? `começa por “${esc(p.firstStep)}”` : "",
  ].filter(Boolean);
  let acts: string;
  if (picking === p.id) acts = datePick(p);
  else if (kind === "before")
    acts = `<div class="item-acts">
      ${btn("taskToday", "Hoje", "", `data-id="${p.id}"`)}
      ${btn("taskLater", "Outro dia", "", `data-id="${p.id}"`)}
      ${btn("taskDrop", "Soltar", "quiet", `data-id="${p.id}"`)}
    </div>`;
  else if (kind === "today")
    acts = `<div class="item-acts">
      ${btn("startPlan", "Começar", "", `data-id="${p.id}"`)}
      ${btn("taskDone", "Já fiz", "", `data-id="${p.id}"`)}
      ${btn("taskLater", "Outro dia", "quiet", `data-id="${p.id}"`)}
      ${btn("removePlan", "✕", "quiet", `data-id="${p.id}" aria-label="Tirar da lista"`)}
    </div>`;
  else
    acts = `<div class="item-acts">
      ${btn("taskToday", "Hoje", "", `data-id="${p.id}"`)}
      ${btn("removePlan", "✕", "quiet", `data-id="${p.id}" aria-label="Tirar da lista"`)}
    </div>`;
  return `<li>
    <div class="item-text"><span>${esc(p.text)}</span>${subs.length ? `<span class="sub">${subs.join(" · ")}</span>` : ""}</div>
    ${acts}
  </li>`;
}

function renderPlan() {
  if (!data) return;
  const plan = data.plan;
  const t = plan.today;
  const before = plan.tasks.filter((p) => p.day < t);
  const todays = plan.tasks.filter((p) => p.day === t);
  const later = plan.tasks.filter((p) => p.day > t);
  const groups: string[] = [];
  if (before.length) {
    groups.push(`<h3>Ficou de antes</h3><ul class="plan-list">${before.map((p) => taskRow(p, "before")).join("")}</ul>`);
  }
  for (const m of MOMENTS) {
    const items = plan.routineToday.filter((i) => i.moment === m);
    if (!items.length) continue;
    const allDone = items.every((i) => i.status) && items.some((i) => i.status === "feito");
    groups.push(`<h3>${allDone ? `${MOMENT_LABEL[m]}: feito.` : MOMENT_LABEL[m]}</h3>
      <ul class="plan-list routine-list">${items.map(routineRow).join("")}</ul>`);
  }
  if (todays.length) {
    groups.push(`<h3>Tarefas</h3><ul class="plan-list">${todays.map((p) => taskRow(p, "today")).join("")}</ul>`);
  }
  const r = plan.routineToday;
  const routineDone = r.length > 0 && r.every((i) => i.status) && r.some((i) => i.status === "feito");
  $("planBody").innerHTML = groups.length
    ? (routineDone ? `<p class="cheer">Rotina de hoje: feita. Pode se gabar (com moderação).</p>` : "") + groups.join("")
    : `<p class="empty">Nada pra hoje. Dia livre ou dia de improviso: o Focora topa os dois.</p>`;
  const open = before.length + todays.length + r.filter((i) => !i.status).length;
  $("planCount").textContent = open ? String(open) : "";

  const up = $("upcoming") as HTMLDetailsElement;
  up.hidden = !later.length;
  $("upcomingTitle").textContent = `Próximos dias · ${later.length}`;
  $("upcomingList").innerHTML = later.map((p) => taskRow(p, "later")).join("");
  ($("planDate") as HTMLInputElement).min = addDays(t, 1);
}

function renderDrawer() {
  if (!data) return;
  const n = data.thoughts.length;
  $("drawerPanel").hidden = n === 0;
  $("drawerTitle").innerHTML = `Gaveta <span class="count">${plural(n, "pensamento", "pensamentos")}</span>`;
  $("drawerList").innerHTML = data.thoughts
    .map(
      (t) => `<li>
        <div class="item-text"><span>${esc(t.text)}</span></div>
        <div class="item-acts">
          ${btn("toPlan", "Virar tarefa", "", `data-id="${t.id}"`)}
          ${btn("delThought", "✕", "quiet", `data-id="${t.id}" aria-label="Apagar"`)}
        </div>
      </li>`,
    )
    .join("");
}

// ---------- Rotina ----------

function rootTag(r: RoutineInfo) {
  if (r.struggle) return `<span class="tag soft">não está pegando</span>`;
  if (r.rooted) return `<span class="tag">criou raiz</span>`;
  return `<span class="tag faint">criando raiz${r.dueRecent ? ` · ${r.doneRecent} de ${plural(r.dueRecent, "dia", "dias")}` : ""}</span>`;
}

function editForm(r: RoutineInfo) {
  const moments = MOMENTS.map((m) => `<option value="${m}" ${m === r.moment ? "selected" : ""}>${MOMENT_LABEL[m]}</option>`).join("");
  const days = WEEKDAYS.map(
    ([d, b]) => `<button class="day" type="button" data-act="editDay" data-bit="${b}" aria-pressed="${!!(editBits & b)}">${d}</button>`,
  ).join("");
  return `<li class="editing">
    <form class="r-edit" data-id="${r.id}">
      <input class="field sm" name="text" value="${esc(r.text)}" aria-label="O que se repete" autocomplete="off" />
      <div class="r-edit-row">
        <select class="field sm" name="moment" aria-label="Momento">${moments}</select>
        <input class="field sm" type="time" name="at" value="${r.atMin != null ? hhmm(r.atMin) : ""}" aria-label="Hora certa (opcional)" />
      </div>
      <div class="days">${days}</div>
      <input class="field sm" name="step" value="${esc(r.firstStep ?? "")}" placeholder="Primeiro passo de sempre (opcional)" autocomplete="off" />
      <div class="row">
        <button class="btn sm primary" type="submit">Salvar</button>
        ${btn("cancelEdit", "Cancelar", "quiet")}
      </div>
    </form>
  </li>`;
}

function renderRoutine() {
  if (!data) return;
  const plan = data.plan;
  const { used, total } = plan.slots;
  $("slots").textContent = total == null ? "Sem limite (modo monge)" : `${used} de ${total} vagas`;
  const active = plan.routine.filter((r) => !r.waiting);
  const waiting = plan.routine.filter((r) => r.waiting);
  if (!active.length) {
    $("routineList").innerHTML = `<p class="empty">Rotina em branco. Sem pressa: ela pode nascer do que você já faz. Quando uma tarefa se repetir, eu aviso.</p>`;
  } else {
    $("routineList").innerHTML = MOMENTS.map((m: Moment) => {
      const items = active.filter((r) => r.moment === m);
      if (!items.length) return "";
      const rows = items
        .map((r) => {
          if (editing === r.id) return editForm(r);
          const meta = [daysLabel(r.days), r.atMin != null ? `~${hourLabel(r.atMin)}` : "", r.firstStep ? `começa por “${esc(r.firstStep)}”` : ""]
            .filter(Boolean)
            .join(" · ");
          return `<li>
            <div class="item-text"><span>${esc(r.text)} ${rootTag(r)}</span><span class="sub">${meta}</span></div>
            <div class="item-acts">
              ${btn("edit", "Editar", "", `data-id="${r.id}"`)}
              ${r.struggle ? btn("adjust", "Ajustar", "", `data-id="${r.id}"`) : ""}
              ${btn("removeRoutine", "Tirar", "quiet", `data-id="${r.id}"`)}
            </div>
          </li>`;
        })
        .join("");
      return `<h3>${MOMENT_LABEL[m]}</h3><ul class="plan-list">${rows}</ul>`;
    }).join("");
  }
  const free = total == null || used < total;
  $("waitingPanel").hidden = !waiting.length;
  $("waitingList").innerHTML = waiting
    .map(
      (r) => `<li>
        <div class="item-text"><span>${esc(r.text)}</span><span class="sub">${MOMENT_LABEL[r.moment]} · ${daysLabel(r.days)}</span></div>
        <div class="item-acts">
          ${btn("activate", "Pôr na rotina", "", `data-id="${r.id}" ${free ? "" : "disabled"}`)}
          ${btn("dropWaiting", "✕", "quiet", `data-id="${r.id}" aria-label="Tirar"`)}
        </div>
      </li>`,
    )
    .join("");
  document.querySelectorAll<HTMLInputElement>("[data-start]").forEach((input) => {
    if (document.activeElement !== input) input.value = hhmm(plan.starts[Number(input.dataset.start)]);
  });
  const sw = $("remSwitch");
  sw.setAttribute("aria-checked", String(plan.reminders));
  $("remLabel").textContent = `Lembretes da rotina: ${plan.reminders ? "ligados" : "desligados"}`;
  $("reviewLine").textContent = `Revisão da semana: ${plan.review}`;
}

// ---------- Semanas ----------

const WEEK_LETTERS = ["S", "T", "Q", "Q", "S", "S", "D"];
const LEGEND: [string, string][] = [["feito", "feito"], ["nao", "não rolou"], ["hoje_nao", "hoje não"], ["fora", "não era dia"]];

function renderWeek() {
  if (!week) return;
  const w = week;
  const first = w.days[0];
  const last = w.days[6];
  const d = (ymd: string) => Number(ymd.slice(8));
  const month = (ymd: string) => new Date(`${ymd}T12:00`).toLocaleDateString("pt-BR", { month: "short" });
  $("weekTitle").textContent =
    weekOffset === 0 ? "Esta semana" : `Semana de ${d(first)}${month(first) !== month(last) ? ` de ${month(first)}` : ""} a ${d(last)} de ${month(last)}`;
  ($("nextWeek") as HTMLButtonElement).disabled = weekOffset === 0;
  const empty = !w.items.length && !w.this.tasks && !w.this.focusMs;
  $("weekTrend").textContent = empty ? "Semana sem registros. Tem semana que é pra outras coisas." : TREND_TEXT[w.trend];

  if (!w.items.length) {
    $("weekRows").innerHTML = `<p class="empty">Sem rotina ainda, então sem bolinhas. Quando quiser, a aba Rotina está aqui do lado.</p>`;
  } else {
    const legend = LEGEND.map(([c, l]) => `<span><i class="dot ${c}"></i>${l}</span>`).join("");
    const head = `<div class="week-row head"><span></span><span class="dots">${WEEK_LETTERS.map((l, i) => `<b class="${w.days[i] === w.today ? "is-today" : ""}">${l}</b>`).join("")}</span><span></span></div>`;
    const rows = w.items
      .map((r) => {
        const tags = [r.rooted ? `<span class="tag">criou raiz</span>` : "", r.struggling ? `<span class="tag soft">não está pegando</span>` : ""].join("");
        return `<div class="week-row">
          <span class="week-name">${esc(r.text)} ${tags}</span>
          <span class="dots">${r.cells.map((c) => `<i class="dot ${c}"></i>`).join("")}</span>
          <span class="week-count"><b>${r.done} de ${r.due}</b><span class="sub">${r.done} esta semana · ${r.prevDone} na passada</span></span>
        </div>`;
      })
      .join("");
    $("weekRows").innerHTML = `<div class="legend">${legend}</div>${head}${rows}`;
  }
  $("weekFocus").textContent = focusText(w.this.focusMs);
  $("weekFocusPrev").textContent = `semana passada: ${focusText(w.prev.focusMs)}`;
  $("weekTasks").textContent = `${plural(w.this.tasks, "concluída", "concluídas")} · ${plural(w.this.postponed, "adiada", "adiadas")}`;
  $("weekTasksPrev").textContent = `semana passada: ${plural(w.prev.tasks, "concluída", "concluídas")} · ${plural(w.prev.postponed, "adiada", "adiadas")}`;
}

// ---------- loading ----------

function renderAll() {
  const title = new Date().toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long" });
  $("today").textContent = title.charAt(0).toUpperCase() + title.slice(1);
  renderNow();
  renderDone();
  renderPlan();
  renderDrawer();
  renderRoutine();
}

async function load() {
  const from = startOfDay(dayOffset);
  const [s, o] = await Promise.all([
    invoke<StateView>("get_state"),
    invoke<Overview>("overview", { from, to: from + DAY }),
  ]);
  state = s;
  snapshotAt = performance.now();
  data = o;
  renderAll();
  if (tab === "semanas") loadWeek();
}

async function loadWeek() {
  week = await invoke<WeekView>("week_view", { offset: weekOffset });
  renderWeek();
}

function showTab(next: Tab) {
  tab = next;
  document.querySelectorAll<HTMLElement>("[data-tab]").forEach((t) => t.setAttribute("aria-selected", String(t.dataset.tab === next)));
  document.querySelectorAll<HTMLElement>("[data-page]").forEach((p) => (p.hidden = p.dataset.page !== next));
  document.documentElement.scrollTop = 0;
  if (next === "semanas") loadWeek();
}

// Only the numbers that move; everything else waits for a state change.
setInterval(() => {
  if (!state?.task) return;
  const el = document.getElementById("nowTime");
  if (el) el.textContent = formatClock(liveElapsed());
  const focus = document.getElementById("focusStat");
  if (focus && data && dayOffset === 0) focus.textContent = focusText(data.day.focusMs + liveElapsed());
}, 1000);

// ---------- actions ----------

const idOf = (el: HTMLElement) => Number(el.dataset.id);
const taskOf = (el: HTMLElement) => data?.plan.tasks.find((p) => p.id === idOf(el));
const routineOf = (el: HTMLElement) => data?.plan.routine.find((r) => r.id === idOf(el));

const actions: Record<string, (el: HTMLElement) => unknown> = {
  close: () => invoke("hide_home_window"),
  sounds: () => invoke("open_sounds"),
  newTask: () => invoke("new_task"),
  resume: () => invoke("resume_parked"),
  dropParked: () => invoke("drop_parked"),
  startPlan: (el) => invoke("start_plan", { id: idOf(el) }),
  removePlan: (el) => invoke("remove_plan", { id: idOf(el) }),
  toPlan: (el) => invoke("thought_to_plan", { id: idOf(el) }),
  delThought: (el) => invoke("resolve_thought", { id: idOf(el), outcome: "apagado" }),
  prevDay: () => {
    dayOffset--;
    load();
  },
  nextDay: () => {
    dayOffset = Math.min(0, dayOffset + 1);
    load();
  },

  // tasks with a day
  taskToday: (el) => {
    const p = taskOf(el);
    if (!p) return;
    // Bringing it back from a passed day is putting it off once more.
    if (p.day < today() && isStuck(p)) return invoke("plan_conversation", { id: p.id });
    return invoke("plan_to_day", { id: p.id, day: today() });
  },
  taskLater: (el) => {
    const p = taskOf(el);
    if (!p) return;
    if (isStuck(p)) return invoke("plan_conversation", { id: p.id });
    picking = p.id;
    renderPlan();
    const input = document.querySelector<HTMLInputElement>(`[data-pick="${p.id}"]`);
    input?.focus();
    try {
      input?.showPicker?.();
    } catch {
      // Some webviews only open the picker on a direct click.
    }
  },
  cancelPick: () => {
    picking = null;
    renderPlan();
  },
  taskDrop: (el) => invoke("plan_drop", { id: idOf(el) }),
  taskDone: (el) => invoke("plan_done", { id: idOf(el) }),
  addDay: (el) => {
    addDay = el.dataset.day === "other" ? "other" : Number(el.dataset.day);
    document.querySelectorAll<HTMLElement>(".seg-btn").forEach((b) => b.setAttribute("aria-pressed", String(b === el)));
    const date = $("planDate") as HTMLInputElement;
    date.hidden = addDay !== "other";
    if (addDay === "other") {
      date.focus();
      try {
        date.showPicker?.();
      } catch {
        // as above
      }
    } else {
      $("planInput").focus();
    }
  },

  // routine today
  startRoutine: (el) => invoke("start_routine", { id: idOf(el) }),
  markDone: (el) => invoke("routine_mark", { id: idOf(el), status: "feito" }),
  markSkip: (el) => invoke("routine_mark", { id: idOf(el), status: "hoje_nao" }),
  unmark: (el) => invoke("routine_unmark", { id: idOf(el) }),

  // Rotina tab
  wizard: () => invoke("routine_wizard"),
  edit: (el) => {
    const r = routineOf(el);
    if (!r) return;
    editing = r.id;
    editBits = r.days;
    renderRoutine();
    document.querySelector<HTMLInputElement>(".r-edit [name=text]")?.focus();
  },
  editDay: (el) => {
    editBits ^= Number(el.dataset.bit);
    el.setAttribute("aria-pressed", String(!!(editBits & Number(el.dataset.bit))));
  },
  cancelEdit: () => {
    editing = null;
    renderRoutine();
  },
  adjust: (el) => invoke("routine_adjust", { id: idOf(el), remove: false }),
  removeRoutine: (el) => invoke("routine_adjust", { id: idOf(el), remove: true }),
  activate: (el) => invoke("routine_activate", { id: idOf(el) }),
  dropWaiting: (el) => invoke("routine_remove", { id: idOf(el) }),
  reminders: () => invoke("routine_settings", { starts: null, reminders: !data?.plan.reminders }),

  // Semanas tab
  prevWeek: () => {
    weekOffset--;
    loadWeek();
  },
  nextWeek: () => {
    weekOffset = Math.min(0, weekOffset + 1);
    loadWeek();
  },
};

document.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  const tabBtn = target.closest<HTMLElement>("[data-tab]");
  if (tabBtn) return showTab(tabBtn.dataset.tab as Tab);
  const el = target.closest<HTMLElement>("[data-act]");
  if (el && !(el as HTMLButtonElement).disabled) actions[el.dataset.act!]?.(el);
});

document.addEventListener(
  "toggle",
  (e) => {
    const d = e.target as HTMLDetailsElement;
    if (!d.dataset?.key) return;
    if (d.open) openDone.add(d.dataset.key);
    else openDone.delete(d.dataset.key);
  },
  true,
);

document.addEventListener("change", async (e) => {
  const input = e.target as HTMLInputElement;
  // A date picked after "Outro dia".
  if (input.dataset.pick && input.value) {
    const id = Number(input.dataset.pick);
    picking = null;
    await invoke("plan_to_day", { id, day: input.value });
    return;
  }
  // The start of manhã, tarde or noite.
  if (input.dataset.start != null && data) {
    const starts = [...document.querySelectorAll<HTMLInputElement>("[data-start]")].map((i) => {
      const [h, m] = i.value.split(":").map(Number);
      return h * 60 + m;
    });
    if (starts.some(Number.isNaN)) return;
    await invoke("routine_settings", { starts, reminders: null }).catch(() => {
      input.classList.add("shake");
      setTimeout(() => input.classList.remove("shake"), 300);
      renderRoutine();
    });
  }
});

document.addEventListener("submit", async (e) => {
  const form = e.target as HTMLFormElement;
  if (!form.classList.contains("r-edit")) return;
  e.preventDefault();
  const f = new FormData(form);
  const at = String(f.get("at") ?? "");
  const [h, m] = at.split(":").map(Number);
  const text = String(f.get("text") ?? "").trim();
  if (!text || !editBits) {
    form.querySelector<HTMLElement>(text ? ".days" : "[name=text]")?.classList.add("shake");
    return;
  }
  editing = null;
  await invoke("routine_update", {
    id: Number(form.dataset.id),
    text,
    moment: f.get("moment"),
    days: editBits,
    atMin: at ? h * 60 + m : null,
    firstStep: String(f.get("step") ?? "").trim() || null,
    reason: null,
  });
});

const planInput = $("planInput") as HTMLInputElement;
const planDate = $("planDate") as HTMLInputElement;
planInput.addEventListener("keydown", async (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const text = planInput.value.trim();
  if (!text) return;
  const day = addDay === "other" ? planDate.value : addDays(today(), addDay);
  if (!day || day < today()) {
    planDate.hidden = false;
    planDate.classList.add("shake");
    setTimeout(() => planDate.classList.remove("shake"), 300);
    return planDate.focus();
  }
  planInput.value = "";
  await invoke("add_plan", { text, day });
});
// Picking the date goes back to the text, ready for Enter.
planDate.addEventListener("change", () => planInput.value.trim() && planInput.focus());

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  e.preventDefault();
  const active = document.activeElement;
  if (active === planInput && planInput.value) planInput.value = "";
  else if (editing != null) actions.cancelEdit(document.body);
  else if (picking != null) actions.cancelPick(document.body);
  else invoke("hide_home_window");
});

// Each time it comes back into view it starts from today.
window.addEventListener("focus", () => {
  dayOffset = 0;
  load();
});
listen("state", () => load());
load();
