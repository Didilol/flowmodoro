// The entry box: the only window that takes the keyboard, so every conversation lives here.
// Texts: see TEXTOS.md at the project root (kept out of git).
import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { Mascot } from "./mascot";
import { playSplash, type SplashTarget } from "./splash";
import "./styles.css";
import {
  EVERY_DAY,
  MOMENT_LABEL,
  MOMENT_OF,
  MOMENT_THIS,
  REFS_GOAL,
  TREND_TEXT,
  WEEKDAYS,
  WEEKDAYS_ONLY,
  WEEKEND,
  addDays,
  dateShort,
  dayLabel,
  escapeHtml as esc,
  formatHuman,
  hourLabel,
  isStuck,
  parseHour,
  replay,
  toYmd,
  type AdjustData,
  type Moment,
  type PlanItem,
  type PlanView,
  type Settings,
  type StateView,
  type Suggest,
  type TaskView,
  type Thought,
  type TodayItem,
  type WeekView,
} from "./shared";

type Stage =
  | "intent" | "tutOffer" | "tutUntil" | "firstStep"
  | "next" | "practice" | "watchUntil"
  | "lost" | "lost2" | "smaller" | "park" | "where" | "parkConfirm"
  | "dump" | "breathe" | "back" | "pick"
  | "done" | "drawer" | "note"
  | "refsDone" | "refsNudge"
  // tasks whose day passed
  | "leftover" | "stuck" | "stuckStep" | "when"
  // putting something in the routine
  | "rName" | "rMoment" | "rDays" | "rDaysPick" | "rTime" | "rStep" | "rDone" | "slots" | "slotsSwap"
  // a routine item that isn't happening
  | "adjust" | "adjMini" | "adjMoment" | "adjDays" | "adjRemove" | "adjDone"
  // the weekly review
  | "rev1" | "rev2" | "rev3" | "rev4" | "revEnd";

/** A routine item being put together, one question at a time. */
type Draft = {
  text: string;
  moment: Moment | null;
  days: number;
  atMin: number | null;
  firstStep: string | null;
  waiting: boolean;
  replaceId: number | null;
  /** Where it came from: the "Feito" screen, the Rotina tab or the weekly review. */
  from: "seed" | "tab" | "review";
};
type DoneExtras = {
  reminder: Suggest | null;
  seed: { title: string; days: number; firstStep: string | null } | null;
  rooted: { text: string; done: number; of: number } | null;
};
type IntentCheck = { today: string; review: boolean; leftovers: PlanItem[] };

const card = document.getElementById("card")!;
const TUTORIAL_RE = /\b(aula|tutorial|curso|v[ií]deo)\b|https?:\/\//i;
const PRACTICE_DEFAULT = "Reproduzir no AE o que viu";
const DRAWER_DAYS = 7;
const DAY = 24 * 3600 * 1000;
const INTENT_EXAMPLES = [
  "Ex.: responder aquele e-mail que você está evitando",
  "Ex.: lavar a louça que está te encarando",
  "Ex.: começar o relatório (só começar)",
];
const DONE_EXTRA = ["Mais uma pro “Feito hoje”.", "O mascote está orgulhoso.", "Pode riscar da cabeça."];
const MOMENT_WORD: Record<Moment, string> = { manha: "manhã", tarde: "tarde", noite: "noite", qualquer: "hora" };
const ORDINAL: Record<number, string> = { 3: "Terceiro", 6: "Sexto", 9: "Nono" };
const ADJUSTED = "Ajustado. Rotina que cabe é rotina que fica.";

let state: StateView = { task: null, parkedTitle: null, parkedTutorial: false, parkedPosition: null, drawerCount: 0 };
let stage: Stage = "intent";
const ctx = {
  title: "",
  /** A thought chosen as "more urgent"; it becomes the next task after park/drop. */
  pending: null as string | null,
  /** Task from the list being started; it leaves the list once the task starts. */
  planId: null as number | null,
  /** Routine item being started; finishing the task marks it done. */
  routineId: null as number | null,
  /** The usual first step, ready in the field. */
  firstStep: null as string | null,
  /** "Começar agora, só 5 minutos". */
  fiveMin: false,
  /** A line above the question, after deciding where earlier tasks go. */
  preface: "",
  /** Video minute given when parking a tutorial. */
  position: null as string | null,
  dump: [] as Thought[],
  drawer: [] as Thought[],
  doneMsg: "",
  resumeMsg: "",
  extras: null as DoneExtras | null,
  /** Tasks whose day passed, still without a destination. */
  leftovers: [] as PlanItem[],
  /** The task being decided on in "stuck" and "when". */
  target: null as PlanItem | null,
  wiz: null as Draft | null,
  wizNote: "",
  routine: null as PlanView | null,
  adjust: null as AdjustData | null,
  /** "Tirar" straight from the Rotina tab: "Deixar" just closes. */
  adjustDirect: false,
  /** Day toggles being picked (rDaysPick, adjDays). */
  pickBits: 0,
  confirm: "",
  week: null as WeekView | null,
  inReview: false,
  /** The review came up on its own when the box opened: carry on to the usual question after. */
  reviewChain: false,
};
let suggested: TodayItem[] = [];
let suggestToken = 0;
let breathToken = 0;
let mascotOn = true;
let hideTimer: number | undefined;

const today = () => toYmd(new Date());
const stepText = () => state.task?.step.text ?? "";
const taskTitle = () => state.task?.title ?? ctx.title;
const videoPosition = () => state.task?.tutorial?.position ?? "0:00";
const log = (kind: string, detail?: string) => invoke("log_event", { kind, detail: detail ?? null });
const hide = () => {
  if (stage === "breathe") breath("end");
  return invoke("hide_box");
};
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const pickOne = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)];
const focusText = (ms: number) => (ms < 60000 ? "0 min" : formatHuman(ms));

/** Tutorials get offered the watch/practice split; everything else asks for a first step. */
const startStage = (title: string): Stage => (TUTORIAL_RE.test(title) ? "tutOffer" : "firstStep");

function parseMinute(v: string): string | null {
  const m = v.trim().match(/^(\d{1,3})(?:[:.,]([0-5]\d))?$/);
  return m ? `${Number(m[1])}:${m[2] ?? "00"}` : null;
}

function when(createdAt: number): string {
  const days = Math.floor((Date.now() - createdAt) / DAY);
  if (days < 1) {
    const t = new Date(createdAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    return `hoje às ${t}`;
  }
  return days === 1 ? "ontem" : `há ${days} dias`;
}

const daysLeft = (createdAt: number) => Math.max(1, DRAWER_DAYS - Math.floor((Date.now() - createdAt) / DAY));

// ---------- templates ----------

// Buttons get a number key (1–9) so stages without a text field work from the keyboard.
let keyIndex = 0;
function btn(act: string, label: string, style = "", extra = "") {
  keyIndex++;
  const key = keyIndex <= 9 ? `<span class="key">${keyIndex}</span>` : "";
  return `<button class="btn ${style}" type="button" data-act="${act}" ${extra}>${key}${label}</button>`;
}

const field = (id: string, submit: string, placeholder: string, extra = "") =>
  `<input class="field" id="${id}" data-submit="${submit}" autocomplete="off" spellcheck="false" placeholder="${esc(placeholder)}" ${extra} />`;

const taskLine = (title = taskTitle()) =>
  title ? `<p class="entry-task">Tarefa: <b>${esc(title)}</b></p>` : "";
const routineLine = () =>
  ctx.wiz?.text ? `<p class="entry-task">Rotina: <b>${esc(ctx.wiz.text)}</b></p>` : "";
const note = (text: string) => (text ? `<p class="sub">${esc(text)}</p>` : "");

const momentButtons = (act: string, current?: Moment) =>
  (["manha", "tarde", "noite", "qualquer"] as Moment[])
    .map((m) => btn(act, MOMENT_LABEL[m], m === current ? "primary" : "", `data-m="${m}"`))
    .join("");

const dayToggles = (bits: number, done: string) => `
  <div class="days">${WEEKDAYS.map(([d, b]) => btn("toggleDay", d, "day", `data-bit="${b}" aria-pressed="${!!(bits & b)}"`)).join("")}</div>
  <div class="row">${btn(done, "Pronto", "primary")}</div>`;

/** Mini week: one dot per day, Monday first. */
const dots = (cells: string[]) => `<span class="dots">${cells.map((c) => `<i class="dot ${c}"></i>`).join("")}</span>`;

const VIEWS: Record<Stage, () => string> = {
  intent: () => `
    ${note(ctx.preface)}
    <h1><label for="intent">O que vamos fazer agora?</label></h1>
    ${field("intent", "intent", pickOne(INTENT_EXAMPLES))}
    <p class="hint">Enter continua · Esc fecha</p>
    <div class="suggest" id="suggest" hidden></div>`,

  tutOffer: () => `
    ${taskLine()}
    <h1>Isso tem cara de tutorial. Vamos alternar assistir e praticar?</h1>
    <p class="sub">Um trecho do vídeo, um pouco de mão na massa, repete. Assim o tutorial não vira maratona de série.</p>
    <div class="row">${btn("tutYes", "Sim, alternar", "primary")}${btn("tutNo", "Não, passos normais")}</div>`,

  tutUntil: () => `
    ${taskLine()}
    <h1><label for="until">Vai assistir até que minuto?</label></h1>
    ${field("until", "tutStart", "Ex.: 6:30", 'inputmode="numeric"')}
    <p class="hint">Um trecho curto, até o próximo conceito. Maratona não vale. Enter começa.</p>`,

  firstStep: () => `
    ${taskLine()}
    <h1><label for="s1">Qual o primeiro passo minúsculo?</label></h1>
    ${field("s1", "start", "Ex.: abrir a planilha", ctx.firstStep ? `value="${esc(ctx.firstStep)}" data-select="1"` : "")}
    <button class="linkbtn" type="button" data-act="more">+ adicionar mais passos</button>
    <div class="stack" id="more" hidden>
      <input class="field sm" id="s2" data-submit="start" autocomplete="off" spellcheck="false" placeholder="Passo 2 (opcional)" />
      <input class="field sm" id="s3" data-submit="start" autocomplete="off" spellcheck="false" placeholder="Passo 3 (opcional)" />
    </div>
    <p class="hint">${
      ctx.fiveMin
        ? "Só 5 minutos. Quando o timer ficar âmbar, você decide se segue."
        : ctx.firstStep
          ? "Seu primeiro passo de sempre. Enter começa, ou troque se hoje for diferente."
          : "Tão pequeno que dá até preguiça de não fazer. Enter começa."
    }</p>`,

  next: () => `
    ${taskLine()}
    <h1><label for="next">E agora?</label></h1>
    ${field("next", "next", "Próximo passo minúsculo")}
    <div class="row">${btn("finish", "Terminei a tarefa")}</div>
    <p class="hint">Enter começa o passo · Esc fecha</p>`,

  practice: () => `
    ${taskLine()}
    <h1><label for="practice">Hora de pôr a mão na massa.</label></h1>
    ${field("practice", "practice", "O que vai reproduzir", `value="${PRACTICE_DEFAULT}" data-select="1"`)}
    <div class="row">${btn("skipPractice", "Pular, assistir mais", "quiet")}</div>
    <p class="hint">Enter começa · edite se quiser algo mais específico</p>`,

  watchUntil: () => `
    ${taskLine()}
    ${ctx.resumeMsg ? `<p class="sub">${esc(ctx.resumeMsg)}</p>` : ""}
    <h1><label for="until">Vai assistir até que minuto?</label></h1>
    ${field("until", "watch", `Depois de ${videoPosition()}. Ex.: 12:00`, 'inputmode="numeric"')}
    <div class="row">${btn("finish", "Terminei o tutorial")}</div>`,

  lost: () => `
    <h1>Ainda está em <b>“${esc(stepText())}”</b>?</h1>
    <div class="row">${btn("yes", "Sim, tô nessa", "primary")}${btn("no", "Não")}</div>`,

  lost2: () => `
    <h1>Tudo bem, cérebro é assim mesmo. A tarefa travou ou bateu vontade de mudar de assunto?</h1>
    <div class="row">${btn("travou", "Travou")}${btn("switch", "Mudar de assunto")}${btn("hide", "Voltar ao passo", "quiet")}</div>`,

  smaller: () => `
    <h1><label for="smaller">Bora encolher esse passo. Qual um ainda menor?</label></h1>
    <p class="sub">Em vez de “escrever a introdução”, “escrever a primeira frase”. Menor que isso, só abrir o arquivo.</p>
    ${field("smaller", "smaller", "Passo menor")}`,

  park: () => `
    <h1>Guardar <b>“${esc(taskTitle())}”</b> pra depois ou soltar?</h1>
    <p class="sub">${ctx.pending ? `Depois você começa “${esc(ctx.pending)}”. ` : ""}Se guardar, ela espera quietinha e volta quando você terminar a próxima.</p>
    <div class="row">${btn("keep", "Guardar", "primary")}${btn("drop", "Soltar")}</div>`,

  where: () => `
    <h1><label for="where">Parou em que minuto?</label></h1>
    <p class="sub">Pra você voltar exatamente daqui, sem caçar no vídeo.</p>
    ${field("where", "where", `Ex.: ${videoPosition()}`, 'inputmode="numeric"')}`,

  parkConfirm: () => `
    <h1>Só cabe uma guardada. Guardar esta solta <b>“${esc(state.parkedTitle ?? "")}”</b>. Pode ser?</h1>
    <div class="row">${btn("park", "Pode, guardar a nova", "primary")}${btn("toPark", "Voltar")}</div>`,

  dump: () => `
    <h1><label for="dump">O que está passando na sua cabeça? Despeja aqui.</label></h1>
    ${field("dump", "dump", "Um pensamento, depois Enter")}
    <div class="row"><span class="count" id="dumpCount">${dumpCountText()}</span>${btn("dumpDone", "Pronto, esvaziei", "primary")}</div>`,

  breathe: () => `
    <div class="breath">
      <div class="breath-ring"><div class="circle" id="circle"></div></div>
      <span class="breath-label" id="breathLabel">Inspira</span>
      <span class="sub" id="breathCount">1 de 3</span>
    </div>
    <div class="row">${btn("skipBreath", "Pular", "quiet")}</div>`,

  back: () => `
    <p class="sub">${ctx.dump.length ? "Tudo anotado, nada se perde. " : ""}Agora, só isto:</p>
    <p class="big">${esc(stepText())}</p>
    <div class="row">${btn("backToStep", "Voltar a isso", "primary")}${ctx.dump.length ? btn("urgent", "Algo que anotei é mais urgente") : ""}</div>`,

  pick: () => `
    <h1>Qual delas?</h1>
    <div class="stack">${ctx.dump.map((d, i) => btn("pick", esc(d.text), "pick", `data-i="${i}"`)).join("")}</div>
    <div class="row">${btn("toBack", "Nenhuma, voltar", "quiet")}</div>`,

  done: () => {
    // The bar is gone by now, so the mascot celebrates here.
    const head = `<div class="done-head"><div id="soloMascot"></div><h1>${esc(ctx.doneMsg)}</h1></div>`;
    const x = ctx.extras;
    if (state.parkedTitle) {
      return `${head}
        <p class="sub">“${esc(state.parkedTitle)}” está te esperando.</p>
        <div class="row">${btn("resume", "Retomar", "primary")}${btn("dropParked", "Soltar")}</div>`;
    }
    if (x?.reminder) {
      const r = x.reminder;
      const more = r.items.length > 1 ? ` e mais ${r.items.length - 1}` : "";
      return `${head}
        <p class="sub">Enquanto você focava, chegou a ${MOMENT_WORD[r.moment]}. Da rotina: “${esc(r.items[0].text)}”${more}.</p>
        <div class="row">${btn("reminderStart", "Começar", "primary")}${btn("reminderLater", "Depois")}</div>`;
    }
    if (x?.rooted) {
      return `${head}
        <p class="lead">“${esc(x.rooted.text)}” criou raiz.</p>
        <p class="sub">Feito em ${x.rooted.done} dos últimos 14 dias. Abriu mais uma vaga na rotina.</p>
        <div class="row">${btn("rootNew", "Pôr algo novo", "primary")}${btn("hide", "Depois")}</div>`;
    }
    if (x?.seed) {
      return `${head}
        <p class="lead">Você fez “${esc(x.seed.title)}” em ${x.seed.days} dias diferentes nas últimas 2 semanas.</p>
        <p class="sub">Isso já está com cara de rotina. Quer oficializar?</p>
        <div class="row">${btn("seedYes", "Pôr na rotina", "primary")}${btn("seedNo", "Ainda não")}</div>`;
    }
    if (state.drawerCount) {
      return `${head}
        <p class="sub">A gaveta tem ${plural(state.drawerCount, "coisa", "coisas")}. Dá uma espiada?</p>
        <div class="row">${btn("drawer", "Ver", "primary")}${btn("hide", "Depois")}</div>`;
    }
    return `${head}<p class="sub">${pickOne(DONE_EXTRA)}</p>`;
  },

  drawer: () => {
    if (!ctx.drawer.length) {
      return `<h1>Gaveta vazia. Cabeça leve.</h1><div class="row">${btn("hide", "Fechar", "primary")}</div>`;
    }
    const items = ctx.drawer
      .map(
        (d) => `<li><span>${esc(d.text)}</span>
          <span class="sub">anotado ${when(d.createdAt)} · some em ${plural(daysLeft(d.createdAt), "dia", "dias")}</span>
          <div class="row">${btn("toTask", "Virar tarefa", "", `data-id="${d.id}"`)}${btn("del", "Apagar", "quiet", `data-id="${d.id}"`)}</div></li>`,
      )
      .join("");
    return `<h1>Gaveta</h1><ul class="items">${items}</ul><div class="row">${btn("hide", "Fechar")}</div>`;
  },

  /** A one-line answer that closes by itself. */
  note: () => `<h1>${esc(ctx.confirm)}</h1>`,

  refsDone: () => `
    <h1>${state.task?.step.refsCount ?? REFS_GOAL} referências. Chega de Pinterest por hoje.</h1>
    <p class="sub">Hora de usar o que você juntou.</p>
    <div class="row">${btn("refsEnough", "Seguir", "primary")}</div>`,

  refsNudge: () => `
    <h1>${state.task?.step.refsCount ?? 0} de ${REFS_GOAL}. Já dá?</h1>
    <p class="sub">15 minutos de referência. O Pinterest não acaba, mas a tarefa precisa acabar.</p>
    <div class="row">${btn("refsEnough", "Já tenho o suficiente", "primary")}${btn("hide", "Só mais um pouco")}</div>`,

  // ----- tasks whose day passed -----

  leftover: () => {
    const list = ctx.leftovers;
    const acts = (p: PlanItem, today: string) =>
      `${btn("loToday", today, "", `data-id="${p.id}"`)}${btn("loLater", "Outro dia", "", `data-id="${p.id}"`)}${btn("loDrop", "Soltar", "quiet", `data-id="${p.id}"`)}`;
    if (list.length === 1) {
      const p = list[0];
      const from = p.day === addDays(today(), -1) ? "De ontem" : `Do dia ${dateShort(p.day)}`;
      return `
        <h1>${from}, ficou <b>“${esc(p.text)}”</b>.</h1>
        <p class="sub">Tarefa não some sozinha (infelizmente). Qual o destino dela?</p>
        <div class="row">${acts(p, "Fica pra hoje")}</div>`;
    }
    const items = list
      .map(
        (p) => `<li><span>${esc(p.text)}</span>
          <span class="sub">${dayLabel(p.day, today())}${p.postponed ? ` · adiada ${p.postponed}x` : ""}</span>
          <div class="row">${acts(p, "Hoje")}</div></li>`,
      )
      .join("");
    return `
      <h1>Ficaram ${list.length} tarefas de antes.</h1>
      <p class="sub">Uma decisão rápida pra cada uma, e pronto.</p>
      <ul class="items">${items}</ul>`;
  },

  stuck: () => {
    const t = ctx.target!;
    return `
      <h1><b>“${esc(t.text)}”</b> já foi adiada ${t.postponed + 1} vezes.</h1>
      <p class="sub">Ela está dando voltas no calendário. O que está pegando?</p>
      <div class="stack">
        ${btn("stBig", "É grande demais", "pick")}${btn("stFive", "Começar agora, só 5 minutos", "pick")}
        ${btn("stDrop", "Não importa mais", "pick")}${btn("stDay", "Tem dia certo", "pick")}
      </div>`;
  },

  stuckStep: () => `
    ${taskLine(ctx.target?.text)}
    <h1><label for="pontinha">Então vamos achar a pontinha. Qual o primeiro passo minúsculo?</label></h1>
    ${field("pontinha", "pontinha", "Ex.: abrir o site do banco")}`,

  when: () => `
    ${taskLine(ctx.target?.text)}
    <h1>Pra quando?</h1>
    <div class="row">${btn("whenDays", "Amanhã", "primary", 'data-n="1"')}${btn("whenDays", "Daqui a 2 dias", "", 'data-n="2"')}${btn("whenPick", "Escolher no calendário")}</div>
    <div id="whenBox" hidden><input class="field sm" type="date" id="whenDate" data-submit="when" min="${addDays(today(), 1)}" /></div>`,

  // ----- putting something in the routine -----

  rName: () => `
    ${note(ctx.wizNote)}
    <h1><label for="rname">O que você quer que se repita?</label></h1>
    ${field("rname", "rName", "Ex.: estudar After Effects")}`,

  rMoment: () => `
    ${note(ctx.wizNote)}
    ${routineLine()}
    <h1>Em que momento do dia?</h1>
    <div class="row">${momentButtons("pickMoment")}</div>`,

  rDays: () => `
    ${routineLine()}
    <h1>Em que dias?</h1>
    <div class="row">${btn("pickDays", "Todo dia", "primary", `data-bits="${EVERY_DAY}"`)}${btn("pickDays", "Dias úteis", "", `data-bits="${WEEKDAYS_ONLY}"`)}${btn("pickDays", "Fim de semana", "", `data-bits="${WEEKEND}"`)}${btn("chooseDays", "Escolher")}</div>`,

  rDaysPick: () => `
    ${routineLine()}
    <h1>Em que dias?</h1>
    ${dayToggles(ctx.pickBits, "daysDone")}`,

  rTime: () => `
    ${routineLine()}
    <h1><label for="rtime">Tem hora certa?</label></h1>
    <p class="sub">Opcional. Se tiver, eu aviso nessa hora.</p>
    ${field("rtime", "rTime", "Ex.: 8:00", 'inputmode="numeric"')}
    <div class="row">${btn("noTime", "Sem hora certa", "quiet")}</div>`,

  rStep: () => `
    ${routineLine()}
    <h1><label for="rstep">E o primeiro passo de sempre?</label></h1>
    <p class="sub">Fica salvo: da próxima vez, é só Enter.</p>
    ${field("rstep", "rStep", "Ex.: abrir o AE", ctx.wiz?.firstStep ? `value="${esc(ctx.wiz.firstStep)}" data-select="1"` : "")}
    <div class="row">${btn("skipStep", "Pular", "quiet")}</div>`,

  rDone: () => `
    <h1>${esc(ctx.confirm)}</h1>
    ${note(ctx.wizNote)}
    ${ctx.wiz?.from === "review" ? `<div class="row">${btn("revEnd", "Seguir", "primary")}</div>` : ""}`,

  slots: () => `
    ${routineLine()}
    <h1>As ${ctx.routine?.slots.total ?? 3} vagas da rotina estão ocupadas.</h1>
    <p class="sub">Rotina boa é igual planta: cresce devagar. Quando um item cria raiz, abre mais uma vaga.</p>
    <div class="stack">${btn("slotsWait", "Esperar abrir vaga", "pick")}${btn("slotsSwap", "Trocar por um item", "pick")}${btn("slotsMonk", "Sem limite: sou monge da disciplina", "pick")}</div>`,

  slotsSwap: () => {
    const active = (ctx.routine?.routine ?? []).filter((r) => !r.waiting);
    return `
      ${routineLine()}
      <h1>Qual sai pra esse entrar?</h1>
      <div class="stack">${active.map((r) => btn("swapPick", esc(r.text), "pick", `data-id="${r.id}"`)).join("")}</div>
      <div class="row">${btn("toSlots", "Voltar", "quiet")}</div>`;
  },

  // ----- a routine item that isn't happening -----

  adjust: () => {
    const a = ctx.adjust!;
    const name = `<b>“${esc(a.item.text)}”</b>`;
    const title =
      a.reason === "skips"
        ? `${ORDINAL[a.missed] ?? `${a.missed}º`} “hoje não” seguido pra ${name}.`
        : a.reason === "struggle"
          ? `${name} não rolou em ${a.missed} das últimas ${a.of} vezes.`
          : `Ajustar ${name}?`;
    return `
      <h1>${title}</h1>
      <p class="sub">Sem drama: quando a rotina não cabe, quem muda é a rotina.</p>
      <div class="row">${btn("adjMini", "Diminuir")}${btn("adjMoment", "Trocar de momento")}${btn("adjDays", "Menos dias")}${btn("adjRemove", "Tirar da rotina")}${btn("adjKeep", "Manter", "quiet")}</div>`;
  },

  adjMini: () => `
    <h1><label for="mini">Qual a versão mini?</label></h1>
    <p class="sub">De “ler 10 páginas” pra “ler 1 página”. Pequeno e feito ganha de grande e adiado.</p>
    ${field("mini", "mini", "Versão mini", `value="${esc(ctx.adjust?.item.text ?? "")}" data-select="1"`)}`,

  adjMoment: () => `
    <h1>Em que momento cabe melhor?</h1>
    <div class="row">${momentButtons("adjMomentPick", ctx.adjust?.item.moment)}</div>`,

  adjDays: () => `
    <h1>Em quais dias dá de verdade?</h1>
    ${dayToggles(ctx.pickBits, "adjDaysDone")}`,

  adjRemove: () => `
    <h1>Tirar <b>“${esc(ctx.adjust?.item.text ?? "")}”</b> da rotina?</h1>
    <p class="sub">O histórico fica guardado e a vaga fica livre.</p>
    <div class="row">${btn("adjRemoveYes", "Tirar", "primary")}${btn("adjRemoveNo", "Deixar")}</div>`,

  adjDone: () => `
    <h1>${esc(ctx.confirm)}</h1>
    ${ctx.inReview ? `<div class="row">${btn("revEnd", "Seguir", "primary")}</div>` : ""}`,

  // ----- the weekly review -----

  rev1: () => {
    const { this: a, prev: b, trend } = ctx.week!;
    return `
      <h1>Sua semana em um minuto.</h1>
      <ul class="review">
        <li><b>${plural(a.tasks, "tarefa concluída", "tarefas concluídas")}</b><span>semana passada: ${b.tasks}</span></li>
        <li><b>${focusText(a.focusMs)} de foco</b><span>semana passada: ${focusText(b.focusMs)}</span></li>
        <li><b>${plural(a.steps, "passo", "passos")}</b><span>semana passada: ${b.steps}</span></li>
      </ul>
      <p class="sub">${TREND_TEXT[trend]}</p>
      <div class="row">${btn("revNext", "Seguir", "primary", 'data-from="1"')}${btn("revSkip", "Pular revisão", "quiet")}</div>`;
  },

  rev2: () => {
    const items = ctx.week!.items
      .map((r) => {
        const tags = [r.rooted ? "criou raiz" : "", r.struggling ? "não está pegando" : ""].filter(Boolean);
        return `<li><span class="rev-name">${esc(r.text)}</span>${dots(r.cells)}
          <span class="sub">${r.done} de ${plural(r.due, "dia", "dias")}${tags.length ? ` · ${tags.join(" · ")}` : ""}</span></li>`;
      })
      .join("");
    return `
      <h1>E a rotina?</h1>
      <ul class="review routine">${items}</ul>
      <div class="row">${btn("revNext", "Seguir", "primary", 'data-from="2"')}</div>`;
  },

  rev3: () => {
    const { this: a, prev: b } = ctx.week!;
    const vs =
      a.postponed < b.postponed
        ? `Menos que na semana passada (${b.postponed}). O calendário agradece.`
        : a.postponed > b.postponed
          ? `Mais que na semana passada (${b.postponed}). Vale ver se alguma está grande demais.`
          : "O mesmo tanto da semana passada.";
    return `
      <h1>${plural(a.postponed, "tarefa adiada", "tarefas adiadas")} esta semana.</h1>
      <p class="sub">${vs}</p>
      <div class="row">${btn("revNext", "Seguir", "primary", 'data-from="3"')}</div>`;
  },

  rev4: () => `
    <h1>Tudo de pé. Quer pôr algo novo na rotina?</h1>
    <div class="row">${btn("revNew", "Pôr algo novo", "primary")}${btn("revEnd", "Tá bom assim")}</div>`,

  revEnd: () => `
    <h1>Revisão feita. Boa semana.</h1>
    <p class="sub">Uma tarefa por vez, como sempre.</p>
    <div class="row">${ctx.reviewChain ? btn("revDone", "Seguir", "primary") : btn("hide", "Fechar", "primary")}</div>`,
};

function dumpCountText() {
  return ctx.dump.length ? `${plural(ctx.dump.length, "guardado", "guardados")} na gaveta` : "Enter guarda cada um";
}

// ---------- rendering ----------

/** Lets the mascot on the bar breathe along. */
const breath = (phase: "inhale" | "exhale" | "end") => emitTo("bar", "breath", { phase });

function go(next: Stage) {
  if (stage === "breathe" && next !== "breathe") breath("end");
  stage = next;
  clearTimeout(hideTimer);
  breathToken++;
  keyIndex = 0;
  card.innerHTML = VIEWS[next]();
  const input = card.querySelector<HTMLInputElement>("input:not([hidden] input)");
  if (input) {
    // Number keys would type into the field, so don't advertise them.
    card.querySelectorAll(".key").forEach((k) => k.remove());
    input.focus();
    if (input.dataset.select) input.select();
  } else {
    card.querySelector<HTMLElement>(".btn.primary, .btn")?.focus();
  }
  if (next === "breathe") breathe();
  if (next === "intent") fillSuggest();
  const solo = document.getElementById("soloMascot");
  if (solo) {
    if (mascotOn) new Mascot(solo, false).play("finish");
    else solo.remove();
  }
}

function shake(input: HTMLInputElement) {
  replay(input, "shake");
  input.focus();
}

function hideSoon() {
  hideTimer = window.setTimeout(hide, 1800);
}

/** Shows a short answer, then closes. */
function say(text: string) {
  ctx.confirm = text;
  go("note");
  hideSoon();
}

/** Under "O que vamos fazer agora?": what the routine has for this part of the day. */
async function fillSuggest() {
  const token = ++suggestToken;
  const s = await invoke<Suggest>("routine_suggest").catch(() => null);
  const box = document.getElementById("suggest");
  if (!s || !box || stage !== "intent" || token !== suggestToken) return;
  suggested = s.items;
  if (s.items.length) {
    const chips = s.items
      .map(
        (i) => `<button class="chip" type="button" data-act="suggest" data-id="${i.id}">${esc(i.text)}${
          i.atMin != null ? ` <span>· ~${hourLabel(i.atMin)}</span>` : ""
        }</button>`,
      )
      .join("");
    box.innerHTML = `
      <p class="sub">Da rotina, ${MOMENT_THIS[s.moment]}:</p>
      <div class="chips">${chips}</div>
      <p class="hint">${s.more ? `e mais ${s.more} na Visão geral · ` : ""}Clique pra começar · Tab leva até eles</p>`;
  } else if (s.momentDone) {
    box.innerHTML = `<p class="sub">A rotina ${MOMENT_OF[s.moment]} já foi. Bonito de ver.</p>`;
  } else {
    return;
  }
  box.hidden = false;
}

/** 3 cycles of 4 s in, 6 s out. A longer exhale is what slows things down. */
function breathe() {
  const token = breathToken;
  const alive = () => token === breathToken && stage === "breathe";
  const circle = document.getElementById("circle")!;
  const label = document.getElementById("breathLabel")!;
  const count = document.getElementById("breathCount")!;
  let cycle = 0;
  const inhale = () => {
    if (!alive()) return;
    cycle++;
    label.textContent = "Inspira";
    count.textContent = `${cycle} de 3`;
    breath("inhale");
    circle.style.transitionDuration = "4s";
    circle.style.transform = "scale(1.8)";
    setTimeout(exhale, 4000);
  };
  const exhale = () => {
    if (!alive()) return;
    label.textContent = "Solta devagar";
    breath("exhale");
    circle.style.transitionDuration = "6s";
    circle.style.transform = "scale(1)";
    setTimeout(() => {
      if (!alive()) return;
      if (cycle < 3) return inhale();
      log("respiracao_completa");
      go("back");
    }, 6000);
  };
  requestAnimationFrame(() => requestAnimationFrame(inhale));
}

function flyAway(text: string, input: HTMLInputElement) {
  const fly = document.createElement("span");
  fly.className = "fly";
  fly.textContent = text;
  fly.style.top = `${input.offsetTop + 8}px`;
  card.appendChild(fly);
  fly.addEventListener("animationend", () => fly.remove());
  setTimeout(() => fly.remove(), 1000);
}

// ---------- flow ----------

async function park() {
  await invoke("park_task", { position: ctx.position });
  ctx.position = null;
  afterSwitch();
}

/** After parking or dropping: start the chosen thought, or a fresh intention. */
function afterSwitch() {
  state = { ...state, task: null };
  if (ctx.pending) {
    ctx.title = ctx.pending;
    ctx.pending = null;
    go(startStage(ctx.title));
  } else {
    Object.assign(ctx, { title: "", planId: null, routineId: null, firstStep: null });
    go("intent");
  }
}

/** Starts a task right from a routine item: its name and usual first step are ready. */
function startFromRoutine(item: { id: number; text: string; firstStep: string | null }) {
  Object.assign(ctx, { title: item.text, routineId: item.id, firstStep: item.firstStep, planId: null, fiveMin: false });
  go(startStage(item.text));
}

async function showDone() {
  state = await invoke<StateView>("get_state");
  go("done");
  const x = ctx.extras;
  // Shown once: the celebration is cleared only when it actually made it to the screen.
  if (!state.parkedTitle && !x?.reminder && x?.rooted) invoke("root_seen");
  if (!state.parkedTitle && !state.drawerCount && !x?.reminder && !x?.seed && !x?.rooted) hideSoon();
}

/** The box opened to start something: first the weekly review and the tasks whose day passed. */
async function openIntent() {
  ctx.title = "";
  go("intent");
  const check = await invoke<IntentCheck>("intent_check").catch(() => null);
  if (!check || stage !== "intent") return;
  ctx.leftovers = check.leftovers;
  if (check.review) {
    ctx.reviewChain = true;
    return loadReview();
  }
  if (ctx.leftovers.length) go("leftover");
}

/** One task decided: on to the next, or to the usual question with a word about it. From the
 *  overview (not on the list), just the word and the box closes. */
function leftoverDone(id: number, message: string, alone = message) {
  const wasListed = ctx.leftovers.some((p) => p.id === id);
  ctx.leftovers = ctx.leftovers.filter((p) => p.id !== id);
  if (ctx.leftovers.length) return go("leftover");
  if (!wasListed) return say(alone);
  ctx.preface = message;
  go("intent");
}

async function setDay(day: string) {
  const t = ctx.target;
  if (!t) return hide();
  await invoke("plan_to_day", { id: t.id, day });
  leftoverDone(t.id, "Tudo com destino. Agora sim:", `Combinado: ${dayLabel(day, today())}.`);
}

async function startWizard(draft: Partial<Draft> & { from: Draft["from"] }) {
  ctx.wiz = { text: "", moment: null, days: EVERY_DAY, atMin: null, firstStep: null, waiting: false, replaceId: null, ...draft };
  ctx.wizNote = "";
  ctx.routine = await invoke<PlanView>("routine_state");
  const { used, total } = ctx.routine.slots;
  if (total != null && used >= total) return go("slots");
  wizardOn();
}

const wizardOn = () => go(ctx.wiz?.text ? "rMoment" : "rName");

async function saveWizard() {
  const w = ctx.wiz!;
  let left: number | null;
  try {
    left = await invoke<number | null>("routine_add", {
      text: w.text,
      moment: w.moment,
      days: w.days,
      atMin: w.atMin,
      firstStep: w.firstStep,
      waiting: w.waiting,
      replaceId: w.replaceId,
    });
  } catch {
    // The last slot went in the meantime.
    ctx.routine = await invoke<PlanView>("routine_state");
    return go("slots");
  }
  const m = w.moment ?? "qualquer";
  if (w.waiting) {
    ctx.confirm = "Anotado em “Esperando vaga”, na aba Rotina.";
    ctx.wizNote = "";
  } else {
    ctx.confirm =
      m === "qualquer" ? `Pronto. “${w.text}” está na rotina, a qualquer hora.` : `Pronto. “${w.text}” está na rotina ${MOMENT_OF[m]}.`;
    ctx.wizNote =
      left == null ? "" : left === 0 ? "Essa era a última vaga, por enquanto." : `${left === 1 ? "Sobra 1 vaga" : `Sobram ${left} vagas`}.`;
  }
  go("rDone");
  if (w.from !== "review") hideSoon();
}

/** Saves a change to the item being adjusted. */
async function adjustTo(patch: Partial<{ text: string; moment: Moment; days: number }>) {
  const i = ctx.adjust!.item;
  await invoke("routine_update", {
    id: i.id,
    text: patch.text ?? i.text,
    moment: patch.moment ?? i.moment,
    days: patch.days ?? i.days,
    atMin: i.atMin,
    firstStep: i.firstStep,
    reason: "rotina_ajustada",
  });
  adjustDone(ADJUSTED);
}

function adjustDone(message: string) {
  ctx.confirm = message;
  go("adjDone");
  if (!ctx.inReview) hideSoon();
}

async function loadReview() {
  ctx.week = await invoke<WeekView>("review_data");
  ctx.inReview = true;
  go("rev1");
}

/** The review's screens, skipping what has nothing to show. */
function reviewAfter(from: number) {
  const w = ctx.week!;
  if (from < 2 && w.items.length) return go("rev2");
  if (from < 3 && w.this.postponed) return go("rev3");
  if (w.adjust) {
    ctx.adjust = w.adjust;
    ctx.adjustDirect = false;
    return go("adjust");
  }
  go(w.items.length ? "rev4" : "revEnd");
}

function afterReview() {
  ctx.inReview = false;
  ctx.reviewChain = false;
  if (ctx.leftovers.length) go("leftover");
  else go("intent");
}

const findLeftover = (el: HTMLElement) => ctx.leftovers.find((p) => p.id === Number(el.dataset.id));

const actions: Record<string, (el: HTMLElement) => unknown> = {
  hide,
  more: (el) => {
    el.hidden = true;
    document.getElementById("more")!.hidden = false;
    document.getElementById("s2")!.focus();
  },
  tutYes: () => go("tutUntil"),
  tutNo: () => go("firstStep"),
  finish: async () => {
    const task = await invoke<TaskView | null>("finish_task");
    if (!task) return hide();
    ctx.doneMsg = `Feito. ${formatHuman(task.elapsedMs)} em “${task.title}”.`;
    ctx.extras = await invoke<DoneExtras>("done_extras", { sessionId: task.sessionId, title: task.title }).catch(() => null);
    await showDone();
  },
  skipPractice: () => {
    log("pratica_pulada");
    ctx.resumeMsg = "";
    go("watchUntil");
  },
  yes: () => {
    log("foco_confirmado", stepText());
    hide();
  },
  no: () => go("lost2"),
  travou: () => {
    log("travou", stepText());
    go("smaller");
  },
  switch: () => {
    log("mudou_de_assunto", taskTitle());
    go("park");
  },
  toPark: () => go("park"),
  keep: () => {
    if (state.task?.tutorial) go("where");
    else if (state.parkedTitle) go("parkConfirm");
    else park();
  },
  park,
  drop: async () => {
    await invoke("drop_task");
    afterSwitch();
  },
  dumpDone: () => go("breathe"),
  skipBreath: () => {
    log("respiracao_pulada");
    go("back");
  },
  backToStep: () => {
    log("voltou_ao_passo", stepText());
    hide();
  },
  urgent: () => go("pick"),
  toBack: () => go("back"),
  pick: async (el) => {
    const thought = ctx.dump[Number(el.dataset.i)];
    await invoke("resolve_thought", { id: thought.id, outcome: "virou_tarefa" });
    Object.assign(ctx, { pending: thought.text, planId: null, routineId: null, firstStep: null });
    go("park");
  },
  resume: async () => {
    const task = await invoke<TaskView | null>("resume_parked");
    if (!task?.tutorial) return hide();
    state = await invoke<StateView>("get_state");
    ctx.resumeMsg = `Você parou em ${task.tutorial.position} de “${task.title}”. O vídeo esperou você.`;
    go("watchUntil");
  },
  dropParked: async () => {
    await invoke("drop_parked");
    await showDone();
  },
  drawer: async () => {
    ctx.drawer = await invoke<Thought[]>("list_thoughts");
    go("drawer");
  },
  toTask: async (el) => {
    const text = await invoke<string | null>("resolve_thought", { id: Number(el.dataset.id), outcome: "virou_tarefa" });
    if (!text) return;
    Object.assign(ctx, { title: text, planId: null, routineId: null, firstStep: null });
    go(startStage(text));
  },
  del: async (el) => {
    await invoke("resolve_thought", { id: Number(el.dataset.id), outcome: "apagado" });
    ctx.drawer = await invoke<Thought[]>("list_thoughts");
    go("drawer");
  },
  refsEnough: () => {
    log("refs_suficiente", `${state.task?.step.refsCount ?? 0} referências`);
    invoke("complete_step");
  },

  // routine on the "Feito" screen and under the question
  suggest: (el) => {
    const item = suggested.find((i) => i.id === Number(el.dataset.id));
    if (item) startFromRoutine(item);
  },
  reminderStart: () => {
    const item = ctx.extras?.reminder?.items[0];
    if (item) startFromRoutine(item);
  },
  reminderLater: () => {
    log("lembrete_depois");
    if (ctx.extras) ctx.extras.reminder = null;
    showDone();
  },
  seedYes: () => {
    const s = ctx.extras?.seed;
    if (s) startWizard({ text: s.title, firstStep: s.firstStep, from: "seed" });
  },
  seedNo: () => {
    const s = ctx.extras?.seed;
    if (s) invoke("seed_later", { title: s.title });
    say("Beleza. Não pergunto de novo tão cedo.");
  },
  rootNew: () => startWizard({ from: "tab" }),

  // tasks whose day passed
  loToday: async (el) => {
    const p = findLeftover(el);
    if (!p) return;
    ctx.target = p;
    if (isStuck(p)) return go("stuck");
    await setDay(today());
  },
  loLater: (el) => {
    const p = findLeftover(el);
    if (!p) return;
    ctx.target = p;
    go(isStuck(p) ? "stuck" : "when");
  },
  loDrop: async (el) => {
    const p = findLeftover(el);
    if (!p) return;
    await invoke("plan_drop", { id: p.id });
    leftoverDone(p.id, "Soltou. Uma coisa a menos na cabeça.");
  },
  stBig: () => go("stuckStep"),
  stFive: () => {
    const t = ctx.target!;
    ctx.leftovers = ctx.leftovers.filter((p) => p.id !== t.id);
    Object.assign(ctx, { title: t.text, planId: t.id, routineId: null, firstStep: t.firstStep, fiveMin: true });
    log("tarefa_5_minutos", t.text);
    go(startStage(t.text));
  },
  stDrop: async () => {
    const t = ctx.target!;
    await invoke("plan_drop", { id: t.id });
    leftoverDone(t.id, "Soltou. Às vezes desistir é a decisão mais produtiva do dia.");
  },
  stDay: () => go("when"),
  whenDays: (el) => setDay(addDays(today(), Number(el.dataset.n))),
  whenPick: () => {
    document.getElementById("whenBox")!.hidden = false;
    const input = document.getElementById("whenDate") as HTMLInputElement;
    input.focus();
    try {
      input.showPicker?.();
    } catch {
      // Some webviews only open the picker on a direct click.
    }
  },

  // putting something in the routine
  pickMoment: (el) => {
    ctx.wiz!.moment = el.dataset.m as Moment;
    ctx.wizNote = "";
    go("rDays");
  },
  pickDays: (el) => {
    ctx.wiz!.days = Number(el.dataset.bits);
    go("rTime");
  },
  chooseDays: () => {
    ctx.pickBits = 0;
    go("rDaysPick");
  },
  toggleDay: (el) => {
    ctx.pickBits ^= Number(el.dataset.bit);
    el.setAttribute("aria-pressed", String(!!(ctx.pickBits & Number(el.dataset.bit))));
  },
  daysDone: (el) => {
    if (!ctx.pickBits) return replay(el, "shake");
    ctx.wiz!.days = ctx.pickBits;
    go("rTime");
  },
  noTime: () => {
    ctx.wiz!.atMin = null;
    go("rStep");
  },
  skipStep: () => {
    ctx.wiz!.firstStep = null;
    saveWizard();
  },
  slotsWait: () => {
    ctx.wiz!.waiting = true;
    wizardOn();
  },
  slotsSwap: () => go("slotsSwap"),
  toSlots: () => go("slots"),
  swapPick: (el) => {
    ctx.wiz!.replaceId = Number(el.dataset.id);
    wizardOn();
  },
  slotsMonk: async () => {
    await invoke("slots_unlimited");
    ctx.wizNote = "Combinado, monge. Se pesar, tirar um item não é derrota.";
    wizardOn();
  },

  // adjusting
  adjMini: () => go("adjMini"),
  adjMoment: () => go("adjMoment"),
  adjMomentPick: (el) => adjustTo({ moment: el.dataset.m as Moment }),
  adjDays: () => {
    ctx.pickBits = ctx.adjust!.item.days;
    go("adjDays");
  },
  adjDaysDone: (el) => {
    if (!ctx.pickBits) return replay(el, "shake");
    adjustTo({ days: ctx.pickBits });
  },
  adjRemove: () => {
    ctx.adjustDirect = false;
    go("adjRemove");
  },
  adjRemoveYes: async () => {
    await invoke("routine_remove", { id: ctx.adjust!.item.id });
    adjustDone(ADJUSTED);
  },
  adjRemoveNo: () => (ctx.adjustDirect ? hide() : go("adjust")),
  adjKeep: () => {
    log("rotina_mantida", ctx.adjust!.item.text);
    adjustDone(`Combinado. Mais uma chance pra “${ctx.adjust!.item.text}”.`);
  },

  // weekly review
  revNext: (el) => reviewAfter(Number(el.dataset.from)),
  revSkip: () => {
    log("revisao_pulada");
    if (ctx.reviewChain) afterReview();
    else hide();
  },
  revNew: () => startWizard({ from: "review" }),
  revEnd: () => go("revEnd"),
  revDone: afterReview,
};

const setStep = (text: string | null, kind: string, until: string | null = null, reason: string | null = null) =>
  invoke("set_step", { text, kind, until, reason });

const startTask = (steps: string[], watchUntil: string | null) =>
  invoke("start_task", { title: ctx.title, steps, watchUntil, planId: ctx.planId, routineId: ctx.routineId });

const submits: Record<string, (value: string, input: HTMLInputElement) => unknown> = {
  intent: (v) => {
    Object.assign(ctx, { title: v, planId: null, routineId: null, firstStep: null, fiveMin: false });
    go(startStage(v));
  },
  tutStart: (v, input) => {
    const until = parseMinute(v);
    if (!until) return shake(input);
    return startTask([], until);
  },
  start: () => startTask(["s1", "s2", "s3"].map((id) => (document.getElementById(id) as HTMLInputElement).value), null),
  next: (v) => setStep(v, "normal"),
  practice: (v) => setStep(v, "practice"),
  watch: (v, input) => {
    const until = parseMinute(v);
    if (!until) return shake(input);
    ctx.resumeMsg = "";
    return setStep(null, "watch", until);
  },
  smaller: (v) => setStep(v, "normal", null, "passo_reduzido"),
  where: (v, input) => {
    const position = parseMinute(v);
    if (!position) return shake(input);
    ctx.position = position;
    if (state.parkedTitle) go("parkConfirm");
    else return park();
  },
  dump: async (v, input) => {
    const thought = await invoke<Thought>("add_thought", { text: v });
    ctx.dump.push(thought);
    flyAway(v, input);
    input.value = "";
    const count = document.getElementById("dumpCount")!;
    count.textContent = dumpCountText();
    replay(count, "bump");
  },
  pontinha: async (v) => {
    const t = ctx.target!;
    await invoke("plan_first_step", { id: t.id, step: v });
    await invoke("plan_to_day", { id: t.id, day: today() });
    leftoverDone(t.id, `Anotado. Hoje ela começa por “${v}”.`);
  },
  when: (v, input) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || v <= today()) return shake(input);
    return setDay(v);
  },
  rName: (v) => {
    ctx.wiz!.text = v;
    ctx.wizNote = "";
    go("rMoment");
  },
  rTime: (v, input) => {
    const min = parseHour(v);
    if (min == null) return shake(input);
    ctx.wiz!.atMin = min;
    go("rStep");
  },
  rStep: (v) => {
    ctx.wiz!.firstStep = v;
    return saveWizard();
  },
  mini: (v) => adjustTo({ text: v }),
};

// ---------- events ----------

card.addEventListener("click", (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (el) actions[el.dataset.act!]?.(el);
});

// Picking a date in the calendar is the answer; no Enter needed.
card.addEventListener("change", (e) => {
  const input = e.target as HTMLInputElement;
  if (input.id === "whenDate" && input.value) submits.when(input.value, input);
});

card.addEventListener("keydown", async (e) => {
  if (e.key !== "Enter") return;
  const input = (e.target as HTMLElement).closest<HTMLInputElement>("input[data-submit]");
  if (!input) return;
  e.preventDefault();
  // In the first-step form the required field is always s1, whichever field had Enter.
  const required = input.dataset.submit === "start" ? (document.getElementById("s1") as HTMLInputElement) : input;
  if (!required.value.trim()) return shake(required);
  try {
    await submits[input.dataset.submit!](input.value.trim(), input);
  } catch {
    shake(required);
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    hide();
    return;
  }
  if (/^[1-9]$/.test(e.key) && !(e.target instanceof HTMLInputElement)) {
    const key = [...card.querySelectorAll<HTMLElement>(".key")].find((k) => k.textContent === e.key);
    const button = key?.closest<HTMLElement>("[data-act]");
    if (!button || button.classList.contains("pressed")) return;
    // Show the press before the stage changes, so the key feels like a click.
    button.classList.add("pressed");
    setTimeout(() => {
      button.classList.remove("pressed");
      button.click();
    }, 120);
  }
});

// The window is reused: put the cursor back in the right place whenever it reappears.
window.addEventListener("focus", () => {
  const input = card.querySelector<HTMLInputElement>("input:not([hidden] input)");
  (input ?? card.querySelector<HTMLElement>(".btn.primary, .btn"))?.focus();
});

type BoxMode = {
  mode: string;
  state: StateView;
  title: string | null;
  planId: number | null;
  routineId: number | null;
  step: string | null;
  data: unknown;
};
listen<BoxMode>("box-mode", (e) => {
  const p = e.payload;
  state = p.state;
  Object.assign(ctx, {
    pending: null,
    position: null,
    resumeMsg: "",
    preface: "",
    fiveMin: false,
    extras: null,
    inReview: false,
    reviewChain: false,
    planId: p.planId,
    routineId: p.routineId,
    firstStep: p.step,
  });
  switch (p.mode) {
    case "plan":
    case "routine":
      ctx.title = p.title ?? "";
      return go(startStage(ctx.title));
    case "planSwitch":
    case "routineSwitch":
      // Something is running: park or drop it, then start the new one.
      ctx.title = state.task?.title ?? "";
      ctx.pending = p.title;
      return go("park");
    case "intent":
      return openIntent();
    case "full":
      ctx.dump = [];
      return go("dump");
    case "review":
      return loadReview();
    case "routineNew":
      return startWizard({ from: "tab" });
    case "adjust":
    case "adjRemove":
      ctx.adjust = p.data as AdjustData;
      ctx.adjustDirect = p.mode === "adjRemove";
      return go(p.mode);
    case "stuck":
      ctx.leftovers = [];
      ctx.target = p.data as PlanItem;
      return go(isStuck(ctx.target) ? "stuck" : "when");
    default:
      ctx.title = state.task?.title ?? "";
      go(p.mode as Stage);
  }
});

listen<StateView>("state", (e) => {
  state = e.payload;
});

invoke<StateView>("get_state").then((s) => (state = s));
invoke<Settings>("get_settings").then((s) => (mascotOn = s.mascot));
listen<Settings>("settings", (e) => (mascotOn = e.payload.mascot));
go("intent");
// At launch, the core shows this window only now, for the splash. The box stays hidden
// until the answer, so it never flashes before the splash card.
card.classList.add("behind");
invoke<SplashTarget | null>("claim_splash")
  .then(async (target) => {
    if (target === "box") await openIntent();
    return target ? playSplash(card, target) : undefined;
  })
  .finally(() => card.classList.remove("behind"));
