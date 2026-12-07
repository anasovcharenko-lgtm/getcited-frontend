import { useEffect, useState } from "react";
import { ArrowLeft, ChevronRight, Pencil } from "lucide-react";
import { supabase } from "./supabase";
import { saveAuditRun } from "./saveAudit";
import { apiFetch } from "./api";
import type { AuditData } from "./Dashboard";
import { ProjectTrend } from "./ProjectTrend";

const API_URL = "https://web-production-b2168.up.railway.app";

/* A project is a brand. Everything already hangs off the brand — audits,
   tracked prompts — so introducing a separate entity would add a concept
   without adding a capability. */

type AuditRow = {
  id: string | number;
  brand: string;
  created_at: string;
  visibility_score: number | null;
  total_prompts: number | null;
  country: string | null;
  /* A label the user gave this run. Null on every row that existed before the
     column did, which is why nothing reads it without a fallback. */
  name: string | null;
  language: string | null;
  brand_size: string | null;
  models_used: Record<string, string> | null;
};

type Project = { brand: string; runs: AuditRow[] };
/* What a run is called when nobody has named it.

   Every row read "16 Nov 2026 · 10 prompts", and a brand audited in three
   markets produces seventeen of those. The market was already in the row --
   selected, stored, and shown in the audit's own header -- just never printed
   here, which is the cheapest fix available and the one that should have
   existed before naming was needed at all.

   A name replaces the whole label rather than decorating it: someone who has
   taken the trouble to call a run "Argentina — franchise prompts" does not
   need to be told it had ten prompts in the same breath. The date stays,
   because two runs of the same market are told apart by nothing else. */
/* A one-line editor. Escape abandons, Enter commits, blur commits too --
   someone who types a name and clicks away meant to keep it, and losing it
   would be the kind of small betrayal that stops people naming anything. */
function NameField({ initial, t, onSave, onCancel }: {
  initial: string; t: Strings;
  onSave: (v: string) => void; onCancel: () => void;
}) {
  const [v, setV] = useState(initial);
  return (
    <input
      autoFocus
      value={v}
      placeholder={t.namePlaceholder}
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onSave(v.trim());
        if (e.key === "Escape") onCancel();
      }}
      onBlur={() => onSave(v.trim())}
      className="w-full rounded-md border border-neutral-300 px-2 py-1 text-xs outline-none
                 focus:border-neutral-900"
    />
  );
}

function runLabel(r: AuditRow, t: Strings, fmt: (s: string) => string): string {
  const when = fmt(r.created_at);
  if (r.name) return `${r.name} · ${when}`;
  const parts = [when];
  if (r.country) parts.push(r.country);
  if (r.total_prompts) parts.push(`${r.total_prompts} ${t.prompts}`);
  return parts.join(" · ");
}


type Strings = {
  title: string; sub: string; back: string;
  empty: string; loading: string;
  runs: (n: number) => string;
  lastRun: string; score: string; prompts: string;
  open: string; opening: string; rerun: string; rerunning: string;
  noPayload: string; failed: string;
  samePrompts: (n: number) => string;
  nameRun: string; namePlaceholder: string; nameSaveFailed: string;
  trendTitle: string; trendEmpty: string; notComparable: string;
  noiseFloor: (lo: number, hi: number) => string;
  noiseNone: string; runsOn: (n: number, day: string) => string;
  allMarkets: string;
};

const STR: Record<"en" | "ru", Strings> = {
  en: {
    title: "Your projects", sub: "One project per brand. Opening a past audit costs nothing — nothing is measured again until you ask.",
    back: "Back", empty: "No audits yet. Run one and it will appear here.",
    loading: "Loading…", runs: (n) => `${n} audit${n === 1 ? "" : "s"}`,
    lastRun: "Last run", score: "Visibility", prompts: "prompts",
    open: "Open", opening: "Opening…", rerun: "Run again", rerunning: "Measuring…",
    noPayload: "Saved before results were kept — this one cannot be reopened.",
    failed: "Could not run it. Try again.",
    samePrompts: (n) => `Runs the same ${n} prompt${n === 1 ? "" : "s"} as last time, so the two are comparable.`,
    nameRun: "Name this run", namePlaceholder: "e.g. Argentina — franchise prompts",
    nameSaveFailed: "Could not save the name.",
    trendTitle: "Visibility over time",
    trendEmpty: "One run so far. The trend appears once there are two.",
    notComparable: "different prompts or models — not on the line",
    noiseFloor: (lo) => `Runs made the same day, in the same market, on the same prompts typically land ${lo} points apart. Treat a move smaller than that as noise, not progress.`,
    noiseNone: "No two runs share a day yet, so there is nothing to measure run-to-run variation against. Until then, read small movements cautiously.",
    runsOn: (n, day) => `${n} runs on ${day}`,
    allMarkets: "All markets",
  },
  ru: {
    title: "Ваши проекты", sub: "Проект — это бренд. Открыть прошлый аудит бесплатно: ничего не меряется заново, пока вы не попросите.",
    back: "Назад", empty: "Аудитов пока нет. Прогоните один — он появится здесь.",
    loading: "Загружаем…", runs: (n) => `${n} ${n === 1 ? "аудит" : n < 5 ? "аудита" : "аудитов"}`,
    lastRun: "Последний прогон", score: "Видимость", prompts: "промптов",
    open: "Открыть", opening: "Открываем…", rerun: "Прогнать заново", rerunning: "Измеряем…",
    noPayload: "Сохранён до того, как мы начали хранить результаты — этот открыть нельзя.",
    failed: "Не удалось прогнать. Попробуйте ещё раз.",
    samePrompts: (n) => `Прогонит те же ${n} ${n === 1 ? "промпт" : n < 5 ? "промпта" : "промптов"}, что и в прошлый раз — чтобы результаты можно было сравнить.`,
    nameRun: "Назвать прогон", namePlaceholder: "напр. Аргентина — промпты про франшизу",
    nameSaveFailed: "Не удалось сохранить название.",
    trendTitle: "Видимость по времени",
    trendEmpty: "Пока один прогон. Динамика появится со второго.",
    notComparable: "другие промпты или модели — на линию не идёт",
    noiseFloor: (lo) => `Прогоны одного дня, одного рынка и на тех же промптах обычно расходятся на ${lo} пунктов. Движение меньше этого — шум, а не прогресс.`,
    noiseNone: "Пока нет двух прогонов в один день, не с чем сравнивать разброс. До тех пор мелкие движения читайте осторожно.",
    runsOn: (n, day) => `${n} прогонов за ${day}`,
    allMarkets: "Все рынки",
  },
};

export function Projects({ lang = "en", onBack, onOpen }: {
  lang?: "en" | "ru";
  onBack: () => void;
  onOpen: (data: AuditData, auditId: string | number | null) => void;
}) {
  const t = STR[lang];
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [promptCounts, setPromptCounts] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);

  /* Written straight to the row, not through the API.

     The client already updates this table when a model is added to a finished
     audit, so the permission exists and a backend round trip would buy
     nothing. The local list is updated first: a rename that waits on the
     network before showing feels broken, and if the write fails the message
     says so rather than leaving a name on screen that is not in the database. */
  const rename = async (id: string | number, value: string) => {
    const name = value || null;
    setEditing(null);
    setProjects((ps) => (ps || []).map((proj) => ({
      ...proj,
      runs: proj.runs.map((r) => (String(r.id) === String(id) ? { ...r, name } : r)),
    })));
    const { error: err } = await supabase.from("audits").update({ name }).eq("id", id);
    if (err) {
      console.error("rename failed", err);
      setError(t.nameSaveFailed);
    }
  };

  /* The list no longer carries payloads, so opening one fetches it. One row,
     on a click the person is already waiting on, instead of every row on a
     page load they are not. */
  const fetchPayload = async (id: AuditRow["id"]): Promise<AuditData | null> => {
    const { data, error: err } = await supabase
      .from("audits").select("payload").eq("id", id).maybeSingle();
    if (err) console.error("payload fetch failed", err);
    return ((data as { payload: AuditData | null } | null)?.payload) ?? null;
  };

  const openAudit = async (id: AuditRow["id"]) => {
    setOpening(String(id));
    const payload = await fetchPayload(id);
    setOpening(null);
    if (!payload) { setError(t.noPayload); return; }
    onOpen(payload, id);
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) { if (!cancelled) setProjects([]); return; }
        const { data: rows } = await supabase
          .from("audits")
          /* Deliberately without `payload`. It is the whole audit — every
             answer from every engine — and this list shows a score and a date.
             Two hundred rows of it was tens of megabytes fetched to render
             numbers, and raising the stored answer cap would have multiplied
             that. It is fetched per audit, when one is opened. */
          .select("id, brand, created_at, visibility_score, total_prompts, country, language, brand_size, name, models_used")
          .eq("user_id", user.id)
          .order("created_at", { ascending: false })
          .limit(200);

        const byBrand = new Map<string, AuditRow[]>();
        for (const r of (rows || []) as AuditRow[]) {
          const key = (r.brand || "").trim();
          if (!key) continue;
          if (!byBrand.has(key)) byBrand.set(key, []);
          byBrand.get(key)!.push(r);
        }
        if (!cancelled) setProjects(Array.from(byBrand, ([brand, runs]) => ({ brand, runs })));

        /* How many prompts the latest run of each brand used. This is what a
           re-run repeats: a freshly generated set would measure different
           questions and the two numbers could not be compared. */
        const latest = Array.from(byBrand.values()).map((runs) => runs[0]?.id).filter(Boolean);
        if (latest.length) {
          const { data: prompts } = await supabase
            .from("audit_prompts")
            .select("audit_id, prompt")
            .in("audit_id", latest as (string | number)[]);
          const counts: Record<string, number> = {};
          const seen: Record<string, Set<string>> = {};
          for (const row of (prompts || []) as { audit_id: string | number; prompt: string }[]) {
            const k = String(row.audit_id);
            (seen[k] ||= new Set()).add(row.prompt);
          }
          for (const k of Object.keys(seen)) counts[k] = seen[k].size;
          if (!cancelled) setPromptCounts(counts);
        }
      } catch {
        if (!cancelled) setProjects([]);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const fmt = (iso: string) =>
    new Date(iso).toLocaleDateString(lang === "ru" ? "ru-RU" : "en-GB",
      { day: "numeric", month: "short", year: "numeric" });

  const rerun = async (project: Project) => {
    const last = project.runs[0];
    setBusy(project.brand);
    setError("");
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error("not signed in");

      // The same questions as last time, in the same order they were stored.
      const { data: rows } = await supabase
        .from("audit_prompts")
        .select("prompt")
        .eq("audit_id", last.id)
        .order("id", { ascending: true });
      const prompts = Array.from(new Set(
        ((rows || []) as { prompt: string }[]).map((r) => r.prompt)));
      if (prompts.length === 0) { setError(t.noPayload); return; }

      /* The rivals, the site and the engine list all come from the previous
         run, so a re-run repeats the same measurement rather than a new one.
         The list query no longer carries payloads, so fetch this one. */
      const prev = await fetchPayload(last.id);

      const rivals = (prev?.competitor_ranking || [])
        .filter((c) => !c.is_your_brand)
        .map((c) => ({ name: c.name, website: c.domain ? `https://${c.domain}` : "" }));

      const res = await apiFetch(`${API_URL}/audit`, {
        method: "POST",
        body: JSON.stringify({
          brand: project.brand,
          competitor_list: rivals,
          website: prev?.brand_domain ? `https://${prev.brand_domain}` : "",
          country: last.country || "US",
          language: last.language || "",
          brand_size: last.brand_size || "",
          models: prev?.models_run || [],
          custom_prompts: prompts,
        }),
      });
      const fresh = await res.json();
      if (!res.ok || !Array.isArray(fresh?.results)) { setError(fresh?.detail || t.failed); return; }

      const id = await saveAuditRun({
        userId: user.id, brand: project.brand,
        country: last.country || "US", language: last.language || "",
        brandSize: last.brand_size || "", data: fresh,
      });
      onOpen(fresh, id);
    } catch {
      setError(t.failed);
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="min-h-screen bg-white text-neutral-900">
      <header className="sticky top-0 z-40 border-b border-neutral-100 bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-6 py-4">
          <button onClick={onBack} className="flex items-center gap-2 text-sm text-neutral-500 hover:text-neutral-900">
            <ArrowLeft className="h-4 w-4" /> {t.back}
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-6 py-10">
        <h1 className="text-2xl font-bold">{t.title}</h1>
        <p className="mt-1 text-sm text-neutral-500">{t.sub}</p>
        {error && <p className="mt-4 rounded-lg border border-red-100 bg-red-50 p-3 text-sm text-red-700">{error}</p>}

        {projects === null ? (
          <p className="mt-8 text-sm text-neutral-400">{t.loading}</p>
        ) : projects.length === 0 ? (
          <p className="mt-8 rounded-xl border border-dashed border-neutral-200 p-6 text-center text-sm text-neutral-400">{t.empty}</p>
        ) : (
          <div className="mt-8 space-y-4">
            {projects.map((p) => {
              const last = p.runs[0];
              const count = promptCounts[String(last.id)] || 0;
              return (
                <div key={p.brand} className="rounded-2xl border border-neutral-150 p-5">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-base font-semibold">{p.brand}</p>
                      {editing === String(last.id) ? (
                        <div className="mt-1 max-w-sm">
                          <NameField
                            initial={last.name || ""} t={t}
                            onCancel={() => setEditing(null)}
                            onSave={(v) => rename(last.id, v)}
                          />
                        </div>
                      ) : (
                        <p className="mt-1 flex items-center gap-2 text-xs text-neutral-500">
                          <span className="truncate">
                            {t.runs(p.runs.length)} · {t.lastRun} {runLabel(last, t, fmt)}
                          </span>
                          <button
                            onClick={() => setEditing(String(last.id))}
                            title={t.nameRun}
                            className="shrink-0 text-neutral-300 hover:text-neutral-900">
                            <Pencil className="h-3 w-3" />
                          </button>
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-4">
                      <div className="text-right">
                        <p className="text-xs uppercase tracking-widest text-neutral-400">{t.score}</p>
                        <p className="text-2xl font-bold tabular-nums">{last.visibility_score ?? "—"}%</p>
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <button onClick={() => openAudit(last.id)}
                      disabled={opening === String(last.id)}
                      className="rounded-lg bg-neutral-900 px-4 py-2 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-50">
                      {opening === String(last.id) ? t.opening : t.open}
                    </button>
                    {count > 0 && (
                      <button onClick={() => rerun(p)} disabled={busy === p.brand}
                        className="rounded-lg border border-neutral-200 px-4 py-2 text-xs font-medium text-neutral-600 hover:border-neutral-900 hover:text-neutral-900 disabled:opacity-50">
                        {busy === p.brand ? t.rerunning : t.rerun}
                      </button>
                    )}
                  </div>
                  {count > 0 && <p className="mt-2 text-xs text-neutral-400">{t.samePrompts(count)}</p>}

                  {/* The trend sits above the list of runs, because the
                      question "are we getting anywhere" comes before "which
                      run was which". */}
                  {p.runs.length > 1 && (
                    <div className="mt-4">
                      <ProjectTrend runs={p.runs} t={t} lang={lang} />
                    </div>
                  )}

                  {p.runs.length > 1 && (
                    <div className="mt-4 divide-y divide-neutral-100 border-t border-neutral-100 pt-2">
                      {p.runs.slice(1).map((r) => (
                        <div key={String(r.id)} className="flex items-center gap-2 py-2 text-xs text-neutral-500">
                          {editing === String(r.id) ? (
                            <NameField
                              initial={r.name || ""} t={t}
                              onCancel={() => setEditing(null)}
                              onSave={(v) => rename(r.id, v)}
                            />
                          ) : (
                            <>
                              <button
                                onClick={() => openAudit(r.id)}
                                disabled={opening === String(r.id)}
                                className="min-w-0 flex-1 truncate text-left hover:text-neutral-900 disabled:opacity-50">
                                {runLabel(r, t, fmt)}
                              </button>
                              <button
                                onClick={() => setEditing(String(r.id))}
                                title={t.nameRun}
                                className="shrink-0 text-neutral-300 hover:text-neutral-900">
                                <Pencil className="h-3 w-3" />
                              </button>
                              <span className="flex shrink-0 items-center gap-1 tabular-nums">
                                {r.visibility_score ?? "—"}% <ChevronRight className="h-3 w-3" />
                              </span>
                            </>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}
