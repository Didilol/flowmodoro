export type Kind = "normal" | "watch" | "practice" | "refs";
export type Step = { text: string; kind: Kind; refsCount: number; refsStartedMs: number; nudged: boolean };
export type Tutorial = { position: string; until: string | null };
export type TaskView = {
  sessionId: number;
  title: string;
  step: Step;
  tutorial: Tutorial | null;
  hasQueue: boolean;
  elapsedMs: number;
  paused: boolean;
  routineId: number | null;
};
export type StateView = {
  task: TaskView | null;
  parkedTitle: string | null;
  parkedTutorial: boolean;
  parkedPosition: string | null;
  drawerCount: number;
};
export type Thought = { id: number; text: string; createdAt: number };

export const FIVE_MIN = 5 * 60 * 1000;
export const REFS_GOAL = 5;
export const REFS_NUDGE_MS = 15 * 60 * 1000;

export function formatClock(ms: number): string {
  const t = Math.floor(ms / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export function formatHuman(ms: number): string {
  const m = Math.round(ms / 60000);
  if (m < 1) return "menos de 1 min";
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Restarts a CSS animation class on an element. */
export function replay(el: HTMLElement, cls: string) {
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

export type Settings = { mascot: boolean; timer: "bar" | "circle" | "dot"; peekMin: number };

// ---------- routine ----------

export type Moment = "manha" | "tarde" | "noite" | "qualquer";
export const MOMENTS: Moment[] = ["manha", "tarde", "noite", "qualquer"];
export const MOMENT_LABEL: Record<Moment, string> = { manha: "Manhã", tarde: "Tarde", noite: "Noite", qualquer: "Qualquer hora" };
/** "Da rotina, nesta manhã:" */
export const MOMENT_THIS: Record<Moment, string> = { manha: "nesta manhã", tarde: "nesta tarde", noite: "nesta noite", qualquer: "a qualquer hora" };
/** "está na rotina da manhã." */
export const MOMENT_OF: Record<Moment, string> = { manha: "da manhã", tarde: "da tarde", noite: "da noite", qualquer: "" };

export type TodayItem = {
  id: number;
  text: string;
  moment: Moment;
  atMin: number | null;
  firstStep: string | null;
  status: "feito" | "hoje_nao" | null;
  at: number | null;
  elapsedMs: number | null;
};
export type PlanItem = { id: number; text: string; createdAt: number; day: string; postponed: number; firstStep: string | null };
export type RoutineInfo = {
  id: number;
  text: string;
  moment: Moment;
  days: number;
  atMin: number | null;
  firstStep: string | null;
  waiting: boolean;
  rooted: boolean;
  doneRecent: number;
  dueRecent: number;
  struggle: { missed: number; of: number } | null;
};
export type Slots = { used: number; total: number | null };
export type PlanView = {
  today: string;
  moment: Moment;
  starts: [number, number, number];
  reminders: boolean;
  review: string;
  routineToday: TodayItem[];
  tasks: PlanItem[];
  routine: RoutineInfo[];
  slots: Slots;
};
export type Suggest = { moment: Moment; items: TodayItem[]; more: number; momentDone: boolean };
export type Numbers = { tasks: number; focusMs: number; steps: number; postponed: number };
export type Trend = "subiu" | "igual" | "desceu" | "primeira";
export type AdjustData = { item: RoutineInfo; reason: "skips" | "struggle" | "manual"; missed: number; of: number };
export type WeekRow = {
  id: number;
  text: string;
  cells: ("feito" | "hoje_nao" | "nao" | "fora" | "depois")[];
  done: number;
  due: number;
  prevDone: number;
  prevDue: number;
  rooted: boolean;
  struggling: boolean;
};
export type WeekView = {
  start: string;
  days: string[];
  today: string;
  items: WeekRow[];
  this: Numbers;
  prev: Numbers;
  trend: Trend;
  adjust: AdjustData | null;
};

export const TREND_TEXT: Record<Trend, string> = {
  subiu: "Semana mais forte que a anterior. A semana passada que lute.",
  igual: "Igual à semana passada. Constância também é evolução.",
  desceu: "Semana mais leve que a anterior. Acontece; a próxima começa do zero.",
  primeira: "Primeira semana registrada. A próxima já tem com quem se comparar.",
};

/** Every third time a task is put off, the box asks what's in the way instead. */
export const STUCK_EVERY = 3;
export const isStuck = (p: PlanItem) => (p.postponed + 1) % STUCK_EVERY === 0;

/** Weekdays as bits (1 = domingo … 64 = sábado), listed Monday first. */
export const WEEKDAYS: [string, number][] = [
  ["seg", 2], ["ter", 4], ["qua", 8], ["qui", 16], ["sex", 32], ["sáb", 64], ["dom", 1],
];
export const EVERY_DAY = 127;
export const WEEKDAYS_ONLY = 62;
export const WEEKEND = 65;

export function daysLabel(bits: number): string {
  if (bits === EVERY_DAY) return "todo dia";
  if (bits === WEEKDAYS_ONLY) return "dias úteis";
  if (bits === WEEKEND) return "fim de semana";
  return WEEKDAYS.filter(([, b]) => bits & b).map(([d]) => d).join(", ");
}

/** "8h", "8h30" */
export const hourLabel = (min: number) => `${Math.floor(min / 60)}h${min % 60 ? String(min % 60).padStart(2, "0") : ""}`;
/** "08:30", for time inputs */
export const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/** "8", "8h", "8h30", "8:30", "08.30" → minutes after midnight. */
export function parseHour(v: string): number | null {
  const m = v.trim().toLowerCase().match(/^(\d{1,2})(?:\s*(?:h|:|\.|,)\s*(\d{2})?)?\s*h?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

const fromYmd = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
};
export const toYmd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export function addDays(ymd: string, n: number): string {
  const d = fromYmd(ymd);
  d.setDate(d.getDate() + n);
  return toYmd(d);
}
export const dateShort = (ymd: string) => fromYmd(ymd).toLocaleDateString("pt-BR", { day: "numeric", month: "short" });
const daysBetween = (a: string, b: string) => Math.round((fromYmd(b).getTime() - fromYmd(a).getTime()) / 86_400_000);

/** "hoje", "amanhã", "sexta", "20 de dez." */
export function dayLabel(ymd: string, today: string): string {
  const n = daysBetween(today, ymd);
  if (n === 0) return "hoje";
  if (n === 1) return "amanhã";
  if (n === -1) return "ontem";
  if (n > 1 && n < 7) return fromYmd(ymd).toLocaleDateString("pt-BR", { weekday: "long" }).replace("-feira", "");
  return dateShort(ymd);
}
