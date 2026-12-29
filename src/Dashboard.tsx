import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { eventsBetween, eventsAround } from "./platformEvents";
import { ArrowLeft, ChevronDown, ChevronRight, Lock } from "lucide-react";
import ReactMarkdown from "react-markdown";
import { plainMath } from "./mathText";
import remarkGfm from "remark-gfm";
import { supabase } from "./supabase";
import { saveAddedPrompts, saveAddedModels, activeModels } from "./saveAudit";

/* Prompts a model was asked and came back from with neither an answer nor a
   reason there could not be one. The part of the silence worth retrying, and
   the only part worth warning about.

   Older payloads carry no counts. There a model is either fine or it is not,
   `ok` is the whole story, and one unexplained gap is the honest guess. */
function gapOf(v: { ok?: boolean; answered?: number; asked?: number; absent?: number }): number {
  if (typeof v.asked !== "number" || typeof v.answered !== "number") return v.ok ? 0 : 1;
  return Math.max(0, v.asked - v.answered - (v.absent ?? 0));
}
import { apiFetch } from "./api";
import { isAdmin } from "./admins";

/* ────────────────────────────────────────────────────────────────
   Types — match the current backend response shape (api.py).
   Perplexity / Claude / AI Overview / search-volume / accuracy-check
   are not returned by the API yet — the UI below degrades gracefully
   until those exist (see TODO markers).
   ──────────────────────────────────────────────────────────────── */

export type ModelMentionInfo = {
  mentioned: boolean;
  mentioned_with_link: boolean;
  mentioned_without_link: boolean;
  competitors_found: string[];
  competitors_with_link: string[];
  competitors_without_link: string[];
  answer?: string;
  /* The pages the model actually read to write this answer. The one question a
     reader has in front of an answer that named someone else is "where did that
     come from" — the domain chips could not answer it, because a domain is not a
     page. Optional: audits saved before this existed carry cited_domains only. */
  sources?: string[];
  cited_domains?: string[];
  discovered_brands?: string[];
  /* The engine drew no summary for this query. Set by the backend for the
     search surfaces, and the opposite of "you were not named": nobody was.
     Declared here because the export has to keep the two apart. */
  absent?: boolean;
};

/* Moved to models.ts, re-exported here so the many call sites that import it
   from this file keep working. It had to leave: saveAudit.ts needs the same
   list and cannot import this module without a cycle, so it kept a hand-typed
   copy — and that copy had already lost DeepSeek, which meant DeepSeek rows
   were never written to the history table. */
import { MODELS, type ModelName } from "./models";
export { MODELS };
export type { ModelName };

export type AuditResult = {
  prompt: string;
  /* The direction a prompt was written for — comparison, commercial, problem,
     technical, vertical. Left as a string rather than a union: the list lives
     in the backend's prompt mix, and a union here was already three values
     behind it, which silently made two real types unreachable. */
  prompt_type?: string;
  /* What was actually typed into Bing, when that was not the prompt. Shown
     beside Copilot's answer: a result displayed under a question it was not
     asked is the small lie this audit exists to avoid. */
  search_query?: string;
  /* The sub-questions Yandex rewrote this prompt into. Query fan-out, which
     every engine performs and only this one reports back: the questions a
     page has to answer to be found, rather than the one that was typed. */
  sub_queries?: string[];
  /* Google search volume for the prompt used verbatim as a search phrase.
     Absent when the phrase is too long for the API or Google has no data. */
  search_volume?: number;
  /* The phrase the figure belongs to. Usually NOT the prompt: a prompt is a
     sentence and nobody searches sentences, so the backend derives a short
     phrase and prices that. Shown on screen for the same reason it is stored —
     a volume beside a prompt reads as "this many people typed this". */
  keyword_phrase?: string;
  keyword_source?: "exact" | "derived";
  gemini: ModelMentionInfo;
  chatgpt: ModelMentionInfo;
  // Optional: every run saved before a model existed has no key for it.
  perplexity?: ModelMentionInfo;
  claude?: ModelMentionInfo;
  deepseek?: ModelMentionInfo;
  ai_overview?: ModelMentionInfo;
  copilot?: ModelMentionInfo;
  ai_mode?: ModelMentionInfo;
  yandex?: ModelMentionInfo;
};

const NO_ANSWER: ModelMentionInfo = {
  mentioned: false, mentioned_with_link: false, mentioned_without_link: false,
  competitors_found: [], competitors_with_link: [], competitors_without_link: [],
};

/* A model that is missing from a stored run did not answer; it must read as
   "not measured", never as "measured and absent", which would count against the
   brand in a before-and-after. */
export const infoFor = (r: AuditResult, key: ModelName): ModelMentionInfo =>
  (r[key] as ModelMentionInfo | undefined) ?? NO_ANSWER;

/* One character where an answer used to be, for the rows sent to
   /audit/add-models and /audit/extend.

   Those endpoints read three things out of the rows: the prompt, which models
   each row carries, and whether each of those has an answer. They never read
   the answer. The backend says so in aggregate_audit — the raw answers are
   discarded before the merge, and the numbers come from flags that were
   settled when the answer was first parsed.

   The browser sent every answer anyway. At fifty prompts, nine models and a
   twelve-thousand-character cap that is roughly five megabytes of request
   body, posted to ask which blocks are empty. On 29 December it came back 502,
   which the browser reported as a CORS failure because a proxy error carries
   no CORS headers — three hours of looking in the wrong place.

   A placeholder preserves the only property the server tests. Keep it
   non-empty and keep it short. */
const ANSWER_PLACEHOLDER = "·";

export const withoutAnswers = (rows: AuditResult[]): AuditResult[] =>
  rows.map((row) => {
    const out = { ...row } as unknown as Record<string, unknown>;
    for (const { key } of MODELS) {
      const block = (row as unknown as Record<string, unknown>)[key] as
        ModelMentionInfo | undefined;
      if (!block) continue;
      out[key] = { ...block,
                   answer: (block.answer || "").trim() ? ANSWER_PLACEHOLDER : "" };
    }
    return out as unknown as AuditResult;
  });

/* Which models this particular run used. `models_run` is what the backend
   divided its scores by; the fallback reads the results themselves for runs
   saved before that field existed. */
/* How many answers from this model named the brand.

   Counted, not recovered from the rounded percentage, because the point of
   showing a fraction under the headline is that it can be checked against the
   lists. model_scores is the backend's own count; the two named fields are the
   fallback for runs stored before it, and the results themselves for a model
   that predates both. */
export function modelNamedCount(
  data: { model_scores?: Record<string, number>; gemini_score?: number;
          chatgpt_score?: number; results?: AuditResult[] },
  key: ModelName): number {
  const fromScores = data.model_scores?.[key];
  if (typeof fromScores === "number") return fromScores;
  if (key === "gemini" && typeof data.gemini_score === "number") return data.gemini_score;
  if (key === "chatgpt" && typeof data.chatgpt_score === "number") return data.chatgpt_score;
  return (data.results || []).filter((r) => infoFor(r, key).mentioned).length;
}

/* How many answers this model actually returned.

   One definition, because three separate ones were already on screen at the
   same time. The percentage on a model tab divided by the prompts ASKED while
   the fraction printed beside it divided by the answers RECEIVED: AI Overview
   named the brand once, out of seven answers to ten prompts, and the card read
   "10% · named in 1 of 7". One of seven is fourteen percent. The distribution
   panel below it, doing the same sum its own way, said fourteen — so the same
   model held two scores on one screen.

   Answers, not prompts, is the right denominator: a model that stayed silent
   was not asked and found wanting, and scoring the silence as absence hands a
   worse number to whoever answered least. */
/* The models a combined view may add together.

   Copilot is asked the search phrase behind a prompt rather than the prompt,
   so it answers a different question and the backend leaves it out of
   `answers` and `visibility_score`. Anywhere the screen sums across models —
   a headline numerator, "were you named for this prompt", which rivals showed
   up — it has to sum over the same set, or the two halves of a fraction come
   from different populations. That is how "Sandbox VR — 9 of 7" happened, and
   it would happen again one layer up.

   A run stored before `separate_scores` existed keeps every model, which is
   what it was scored as. */
export function scoredOnly<T extends string>(
  data: { separate_scores?: Record<string, unknown> }, models: T[]): T[] {
  const apart = data.separate_scores || {};
  return models.filter((k) => !(k in apart));
}

export function answeredFor(
  data: { results?: AuditResult[] }, key: ModelName): number {
  return (data.results || []).filter(
    (r) => (infoFor(r, key).answer || "").trim()).length;
}

export function modelsIn(
  data: { models_answered?: string[]; models_run?: string[]; results?: AuditResult[] },
): ModelName[] {
  /* models_answered first: a model that was asked and said nothing has no tab
     worth opening and no row to fill, and counting it would read as "measured,
     not named". models_run is the fallback for runs saved before the backend
     told the two apart; the banner still reports the failure either way. */
  const spoke = (data.models_answered || []).filter(
    (m): m is ModelName => MODELS.some((x) => x.key === m));
  if (spoke.length) return spoke;
  const declared = (data.models_run || []).filter(
    (m): m is ModelName => MODELS.some((x) => x.key === m));
  if (declared.length) return declared;
  return MODELS.map((m) => m.key).filter((k) =>
    (data.results || []).some((r) => r[k] && typeof r[k] === "object"));
}

export type CompetitorStat = {
  name: string;
  is_your_brand: boolean;
  /* Carried by the backend so the page check can fetch each rival's page
     without asking the user to retype URLs the audit already had. */
  domain?: string;
  gemini_mentions: number;
  chatgpt_mentions: number;
  total_mentions: number;
  mention_rate: number;
  mentions_with_link: number;
  mentions_without_link: number;
  rank: number;
};

export type Citation = {
  url: string;
  domain: string;
  gemini_count: number;
  chatgpt_count: number;
  total: number;
  /* The first prompt that cited this page. Superseded by `prompts` and kept
     because audits stored before that still carry only this one. */
  prompt: string;
  prompts?: string[];
  /* One per registered model, named at runtime — perplexity_count and the
     rest — which an index signature is the only way to type. */
  [k: string]: unknown;
};

export type SourceCheck = {
  url: string;
  domain: string;
  status: "absent" | "present" | "unreadable";
  reason: string;
  competitors_on_page: string[];
  /* The page's own <title>. Empty when the fetch never got far enough
     to see one — a timeout, a dead domain — which is exactly when the
     slug fallback has to carry it. */
  title?: string;
  found_in?: "post" | "comment" | "";
  /* What the page's own schema.org markup says it is, when it says anything. */
  declared_kind?: string;
};

export type AuditData = {
  brand: string;
  category: string;
  brand_domain?: string;
  country?: string;
  category_source?: string;
  needs_description?: boolean;
  site_issue?: string;
  language?: string;
  run_at?: string;
  /* Which models actually answered, and when prompts were added to this run.
     Both are needed to extend it honestly. */
  models_run?: string[];
  extended_at?: string;
  added_prompts?: string[];
  models_used?: Record<string, string>;
  model_status?: Record<string, { ok: boolean; enabled?: boolean; selected?: boolean;
    answered?: number; asked?: number; absent?: number; error?: string | null }>;
  visibility_score: number;
  gemini_score: number;
  chatgpt_score: number;
  // Named the brand, per model. The two fields above are the same thing for the
  // first two models and stay because stored runs carry them.
  model_scores?: Record<string, number>;
  /* The denominator the backend divided by, and which models actually spoke.
     A model can be in models_run and absent here: selected, called, silent. */
  answers?: number;
  models_answered?: string[];
  /* Models measured on a different question, each with its own denominator.
     Copilot is asked the search phrase behind a prompt rather than the prompt,
     because the summary on a Bing results page answers search phrases and drew
     nothing at all for conversational ones. Kept out of the headline, since a
     score is only meaningful over one question — see SEPARATE_SCORE in the
     backend. Absent on every run stored before this existed. */
  separate_scores?: Record<string, {
    named: number; answers: number; asked: number; absent: number; score: number }>;
  total_prompts: number;
  /* Named against the convention, and kept that way because stored runs and the
     Supabase columns carry these keys. `mentions_score` is the count of answers
     that name the brand AND link to it — a citation. `citations_score` is the
     count that name it with no link — a mention. The screen maps them to the
     right words; nothing else should read them without this note. */
  mentions_score: number;
  citations_score: number;
  results: AuditResult[];
  competitor_ranking: CompetitorStat[];
  /* Demand and visibility per intent cluster. Optional: a run made before the
     backend computed it has none, and the section hides rather than showing
     zeros that would read as "no demand anywhere". */
  clusters?: Cluster[];
  /* Each brand's share of every naming event in the answers. Optional: runs
     stored before it was computed have none, and the section hides rather than
     showing a share of nothing. */
  share_of_voice?: {
    total: number;
    /* null when nobody was named at all. A share of nothing is undefined, not
       zero, and the two must not render the same. */
    yours: number | null;
    brands: { name: string; mentions: number; is_your_brand: boolean; share: number | null }[];
  };
  citations: Citation[];
  sample_quote?: string;
  recommendations: string;
};

/* ── /page-check: measured from the page, not written by a model ── */

export type KeywordRow = {
  keyword: string;
  search_volume: number | null;
  /* 0-100, chance of reaching the organic top ten. Not the `ad_competition`
     that comes with search volume, which counts advertisers bidding — the two
     are routinely confused and mean different things. */
  keyword_difficulty: number | null;
  cpc: number | null;
  ad_competition: number | null;
  too_long: boolean;
};

/* One intent cluster — comparison questions, commercial questions, and so on.

   Two coverages live here and the screen must keep them apart, because they
   answer different questions and sharing a word would repeat the mistake that
   swapped mentions and citations:

     with_volume     prompts Google had a figure for, bounded by the keyword
                     API's 10-word / 80-character limits
     mention_rate    how often the brand was named, over answers received

   `unique_phrases` is smaller than `with_volume` whenever two prompts derived
   the same search phrase — the sum is over searches, not over our rows. */
export type Cluster = {
  cluster: string;
  prompts: number;
  answers: number;
  named: number;
  mention_rate: number | null;
  with_volume: number;
  unique_phrases: number;
  search_volume_avg: number | null;
  search_volume_total: number | null;
  /* Average monthly demand the brand is currently not named for. */
  missed_demand: number | null;
};

export type PageChange = {
  field: string;
  where: string;
  current: string;
  proposed: string;
};

export type PageFinding = {
  id: string;
  /* The numbers the backend derived its wording from. We phrase the sentence
     ourselves so a Russian reader does not get English inside Russian
     headings; the backend's own strings are the fallback. */
  facts?: Record<string, unknown>;
  severity: "high" | "medium" | "low";
  title: string;
  found: string;
  why: string;
  affects_prompts: string[];
  competitors_doing_it: string[];
  changes: PageChange[];
};

export type PageCheckResult = {
  url?: string;
  brand?: string;
  terms?: string[];
  page?: {
    title: string; h1: string; meta_description: string;
    questions: string[]; schema_types: string[]; body_chars: number;
  };
  placement?: Record<string, boolean | number | string>;
  robots?: { sitemaps: string[]; named_ai_agents: string[]; note: string };
  findings?: PageFinding[];
  competitors?: {
    name: string; url: string; unreadable: string;
    in_title: boolean; in_h1: boolean; in_meta_description: boolean;
    questions: number; has_faq_schema: boolean; names_ai_crawlers: boolean;
  }[];
  blocked_by?: string;
  error?: string;
  detail?: string;
};

type ModelKey = "all" | "chatgpt" | "gemini" | "perplexity" | "deepseek" | "ai_overview" | "copilot" | "ai_mode" | "yandex" | "claude";
type Lang = "en" | "ru";
type View = "overview" | "recommendations" | "uncovered" | "covered" | "competitors" | "open" | "all";

/* ────────────────────────────────────────────────────────────────
   Copy
   ──────────────────────────────────────────────────────────────── */

interface Strings {
  back: string;
  lastRun: string;
  aiVisibilityScore: string;
  bingSearchCard: string;
  bingSearchSub: (named: number, answers: number) => string;
  bingSearchAbsent: (absent: number, asked: number) => string;
  bingSearchNote: string;
  askedAs: (query: string) => string;
  subQueries: string;
  vsCompetitorsAvg: (n: number) => string;
  /* The two words are not interchangeable and the industry fixed their meaning
     before we did: a MENTION is the brand named in the prose, a CITATION is the
     answer crediting your page, normally with a link. The cards used to carry
     them the other way round, which made every number we quoted a client read
     as the opposite of what the same number means in Profound or Peec. */
  mentionRateSub: (named: number, answers: number) => string;
  citationsCard: string;
  citationsCardSub: (pct: number) => string;
  mentionsNoLinkCard: string;
  mentionsNoLinkSub: (pct: number) => string;
  proOnly: string;
  proTooltip: string;
  modelSilentTooltip: string;
  comparedTo: string;
  seeUncovered: string;
  you: string;
  howToFix: string;
  landscapeTitle: string;
  landscapeLegend: string;
  landscapeCited: (n: number, answers: number) => string;
  landscapeBare: (n: number, answers: number) => string;
  landscapeSub: string;
  bestCoveredTitle: string;
  allPromptsTitle: string;
  allPromptsSub: string;
  bucketOfAll: (n: number, total: number) => string;
  seeAllPrompts: string;
  bestCoveredEmpty: string;
  seeCompetitorsDoBetter: string;
  openTitle: string;
  openSub: (n: number) => string;
  openEmpty: string;
  seeOpenPrompts: string;
  seeResultsWithPrompts: string;
  distributionTitle: string;
  modelPerformance: string;
  history: string;
  historyChange: string;
  historyNotEnough: string;
  historyNotEnoughSub: string;
  platformEventsHeading: string;
  whatAiSays: string;
  whatAiSaysEmpty: string;
  seeHowAccurate: string;
  citationsTable: string;
  viewAllCitations: (n: number) => string;
  showLess: string;
  colPrompt: string;
  colSV: string;
  colModel: string;
  colPage: string;
  svPending: string;
  mentionedPrompts: string;
  viewRecommendations: string;
  addPromptsLink: string;
  addPromptsHint: string;
  addPromptsPlaceholder: string;
  addPromptsAction: string;
  addPromptsRunning: string;
  addPromptsCancel: string;
  addPromptsFailed: string;
  addPromptsDone: (added: number, total: number) => string;
  addPromptsDates: (first: string, second: string) => string;
  recommendationsTitle: string;
  recommendationsSub: string;
  pageCheckTitle: string;
  pageCheckSub: string;
  pageCheckUrlLabel: string;
  pageCheckRun: string;
  pageCheckRunning: string;
  pageCheckRerun: string;
  pageCheckNoFindings: string;
  pageCheckFailed: string;
  pageCheckFound: string;
  pageCheckWhy: string;
  pageCheckChange: string;
  pageCheckNow: string;
  pageCheckInstead: string;
  pageCheckAffects: (n: number) => string;
  pageCheckRivals: string;
  pageCheckWrittenBelow: string;
  pageCheckNotChecked: string;
  backToDashboard: string;
  /* Labels only. The descriptions that used to sit under each of these are
     gone: the three areas below carry the explaining now, and a sub-label
     inside an area only has to partition it. */
  catTechnical: string;
  catContent: string;
  catKeywords: string;
  noRecsYet: string;
  /* The three things a recommendation can ask of you: change what is there,
     make something that is not, or get named somewhere you do not control.
     The five categories above still do the sorting — they are what the text is
     matched against — but they are presented inside these. */
  areaFix: string;
  areaFixDesc: string;
  areaBuild: string;
  areaBuildDesc: string;
  areaInfluence: string;
  areaInfluenceDesc: string;
  recWhy: string;
  effortEasy: string;
  effortMedium: string;
  effortHard: string;
  menuPageCheck: string;
  menuKeywords: string;
  menuFix: string;
  menuBuild: string;
  menuInfluence: string;
  infTitle: string;
  infSub: string;
  infRun: string;
  infNotChecked: (pages: number, domains: number) => string;
  infSummary: (gaps: number, present: number, total: number) => string;
  citedShort: (n: number) => string;
  grpNamed: string;
  grpNamedDesc: string;
  grpPassed: string;
  grpPassedDesc: string;
  tierShort: Record<1 | 2 | 3, string>;
  youAndRivals: (names: string) => string;
  askedFor: (n: number) => string;
  csvSources: (n: number) => string;
  csvYes: string;
  csvNo: string;
  csvUnreadable: string;
  csvNotChecked: string;
  csvAnswered: string;
  csvPrompts: string;
  csvNoAnswer: string;
  csvNoSummary: string;
  oppTitle: string;
  oppSub: string;
  oppLine: (cited: number, names: string) => string;
  infYouHere: string;
  infRivalsNotYou: (names: string) => string;
  infTier1: string;
  infTier1Desc: string;
  infTier2: string;
  infTier2Desc: string;
  infTier3: string;
  infTier3Desc: string;
  fgTitle: string;
  fgSub: string;
  fgNotYet: string;
  fgWaiting: string;
  fgSummary: (names: string) => string;
  fgNoGaps: string;
  fgCount: (total: number, yours: number) => string;
  fgFootnote: string;
  fgNames: Record<PageFormat, string>;
  dgTitle: string;
  dgSub: string;
  dgRun: string;
  dgNotRun: (n: number, market: string) => string;
  dgSummary: (withVolume: number, total: number) => string;
  dgNoData: (market: string) => string;
  pageCheckUrlHint: string;
  high: string;
  medium: string;
  low: string;
  uncoveredTitle: string;
  uncoveredSub: (n: number) => string;
  uncoveredEmpty: string;
  mentionedBy: (names: string) => string;
  withLink: string;
  withoutLink: string;
  covered: string;
  notCovered: string;
  modelFailed: (names: string) => string;
  modelPartial: (items: string) => string;
  modelAbsent: (items: string) => string;
  retryModels: string;
  retryModelsBusy: string;
  retryModelsHint: string;
  modelsNotMeasured: (names: string) => string;
  addModelsCta: string;
  addModelsHint: string;
  retryModelsFailed: string;
  sourcesTitle: string;
  menuProjects: string;
  menuHide: string;
  menuShow: string;
  /* The nav has its own labels. Reusing the section headings put "Sources —
     the pages AI models cite most in your category" into a 176px column, which
     wraps to three lines and stops being a menu. A heading explains; a menu
     label only has to be recognisable once you are already on the page. */
  menuScore: string;
  menuRivals: string;
  menuSov: string;
  sovTitle: string;
  sovNobody: string;
  sovDenominator: string;
  sovSub: (yours: number, total: number, brands: number) => string;
  menuCovered: string;
  menuSources: string;
  menuHistory: string;
  menuCitations: string;
  menuRecs: string;
  sourcesSummary: (n: number) => string;
  sourcesChecked: (n: number, present: number) => string;
  sourcesRun: string;
  sourcesRunning: string;
  sourcesRunningN: (n: number) => string;
  sourcesProgress: (done: number, total: number) => string;
  rivalsOnPage: (names: string) => string;
  noRivalsOnPage: string;
  pageUnreadable: string;
  citedTimes: (n: number) => string;
  openDomain: string;
  sourcesFailed: string;
  andMore: (n: number) => string;
  inPost: string;
  inComment: string;
  ofTotal: (a: number, b: number) => string;
  wholeBarAvailable: string;
  competitorsTitle: string;
  competitorsSub: (n: number) => string;
  colPrompt2: string;
  colVolume: string;
  kwTitle: string;
  kwSub: string;
  kwLabel: string;
  kwPlaceholder: string;
  kwRun: string;
  kwRunning: string;
  kwFailed: string;
  kwColKeyword: string;
  kwFullTool: string;
  volumeDerived: string;
  volumeExact: string;
  clTitle: string;
  clSub: string;
  clNoData: string;
  clBarTitle: string;
  clNoVolume: string;
  clNamedShort: (named: number, answers: number) => string;
  promptTypes: Record<string, string>;
  /* The stages each slow request actually goes through, named so the wait is
     legible. Not a progress bar: see WaitingSteps. */
  waitPageCheck: string[];
  waitAddPrompts: (models: string) => string[];
  kwColDifficulty: string;
  kwColCpc: string;
  kwDifficultyTitle: string;
  kwCpcTitle: string;
  kwTooLong: string;
  kwMarket: string;
  kwFootnote: (market: string) => string;
  volumeTitle: string;
  volumeMissing: string;
  colAnswer: string;
  colMentions: string;
  noVolume: string;
  showMore: string;
  selectedCount: (n: number) => string;
  trackHint: string;
  trackButton: string;
  trackSaving: string;
  trackSaved: string;
  trackFailed: string;
  lockedRow: string;
  openAnswer: string;
  trackedTitle: string;
  trackedEmpty: string;
  addedOn: (d: string) => string;
  alsoNamed: string;
  unknownCategory: string;
  unknownCategoryWhy: (reason: string) => string;
  youAppearShort: string;
  youDontAppearShort: string;
  closeAnswer: string;
  seeAiResponse: string;
  hideAiResponse: string;
  citedDomains: string;
  unnamedSources: string;
  noAnswerCaptured: string;
  youAppear: string;
  youDontAppear: string;
  runProvenance: (model: string, date: string) => string;
  responseHeading: string;
}

const STR: Record<Lang, Strings> = {
  en: {
    back: "Back",
    lastRun: "Last run: today",
    aiVisibilityScore: "AI visibility score",
    bingSearchCard: "Bing search visibility",
    bingSearchSub: (named, answers) =>
      `named in ${named} of ${answers} Copilot summaries`,
    bingSearchAbsent: (absent, asked) =>
      `Bing drew no summary for ${absent} of ${asked} queries`,
    bingSearchNote: "Measured on the search phrase behind each prompt, not the prompt itself — Copilot's summary is a search feature and answers search phrases. A different question from the one the assistants were asked, so it is reported beside the score above rather than inside it.",
    askedAs: (q) => `typed into Bing as "${q}"`,
    subQueries: "Yandex searched for:",
    vsCompetitorsAvg: (n) => `vs competitors avg ${n}%`,
    mentionRateSub: (named, answers) => `named in ${named} of ${answers} answers that came back`,
    citationsCard: "Citations",
    citationsCardSub: (pct) => `named with a link to your site · ${pct}% of answers`,
    mentionsNoLinkCard: "Mentions, no link",
    mentionsNoLinkSub: (pct) => `named, but nothing links back · ${pct}% of answers`,
    proOnly: "Pro",
    proTooltip: "Available on paid plans",
    modelSilentTooltip: "Asked on every prompt in this run, and returned nothing to measure.",
    comparedTo: "Where you stand vs competitors",
    seeUncovered: "See uncovered prompts",
    you: "you",
    howToFix: "How to fix this →",
    landscapeTitle: "Competitive landscape",
    landscapeSub: "Named with a link to the site, against named with no link at all",
    landscapeLegend: "Top bar: cited with a link · bottom bar: named, no link · numbers are counts out of answers received",
    landscapeCited: (n, a) => `Cited with a link in ${n} of ${a} answers`,
    landscapeBare: (n, a) => `Named without a link in ${n} of ${a} answers`,
    bestCoveredTitle: "Your best covered topics",
    allPromptsTitle: "All prompts",
    allPromptsSub: "Every prompt in this run, whoever was named. Open one to read each model's answer and the pages it read.",
    bucketOfAll: (n, total) => `${n} of the ${total} prompts in this run.`,
    seeAllPrompts: "See all of them",
    bestCoveredEmpty: "No strongly covered topics yet.",
    seeCompetitorsDoBetter: "See where competitors do better →",
    openTitle: "Prompts nobody has won",
    openSub: (n) => `${n} prompt${n === 1 ? "" : "s"} where neither you nor the competitors you listed were named.`,
    openEmpty: "Every prompt named somebody. No open ground in this set.",
    seeOpenPrompts: "See prompts nobody has won →",
    seeResultsWithPrompts: "See results with prompts",
    distributionTitle: "Distribution by LLM",
    modelPerformance: "Which model performs better",
    history: "Visibility history",
    historyChange: "vs previous audit",
    historyNotEnough: "Not enough data yet",
    historyNotEnoughSub: "Run a few more audits for this brand and the trend will appear here.",
    platformEventsHeading: "The platforms changed something around this run",
    whatAiSays: "What AI says about your brand",
    /* It said "run another audit to try again", which blames a glitch. The
         card is empty because no model named the brand, so there was no
         sentence to quote. That is a result, not a failure. */
    whatAiSaysEmpty: "No model named you in this run, so there is no sentence to quote.",
    seeHowAccurate: "See how accurate this is →",
    /* It was "the pages AI models cite most in your category", which promised
       a ranking. This table is a different cut: one row per question, showing
       where that answer came from. The ranking is the chip list above. */
    citationsTable: "Which sources answer each question",
    viewAllCitations: (n) => `View all ${n} →`,
    showLess: "Show less",
    colPrompt: "Prompt",
    colSV: "Demand",
    colModel: "Model",
    colPage: "Page cited",
    svPending: "—",
    mentionedPrompts: "Prompts where you're mentioned",
    viewRecommendations: "View actionable recommendations",
    addPromptsLink: "Add more prompts to this audit",
    addPromptsHint: "One per line. Only the new ones are measured — the rest are not run or charged again.",
    addPromptsPlaceholder: "which loyalty platform handles black friday load\nhow long does a CDP rollout take",
    addPromptsAction: "Measure and add",
    addPromptsRunning: "Measuring…",
    addPromptsCancel: "Cancel",
    addPromptsFailed: "Could not add those. Try again.",
    addPromptsDone: (added, total) => `Added ${added}. The audit now covers ${total} prompts.`,
    addPromptsDates: (first, second) => `Measured in two sittings — ${first} and ${second}. The figure averages both.`,
    recommendationsTitle: "Actionable recommendations",
    recommendationsSub: "Prioritised fixes to close the gap with your competitors",
    pageCheckTitle: "What is actually on your page",
    pageCheckSub: "Read from your page and compared with the competitors who do get named. Every item below is a change to make, not a suggestion to interpret.",
    pageCheckUrlLabel: "Which page should we check?",
    pageCheckRun: "Check this page",
    pageCheckRunning: "Reading the page…",
    pageCheckRerun: "Check again",
    pageCheckNoFindings: "Nothing to fix on this page — the category is declared where it needs to be, and the crawlers can reach it.",
    pageCheckFailed: "We could not read that page",
    pageCheckFound: "What we found",
    pageCheckWhy: "Why it matters",
    pageCheckChange: "The change",
    pageCheckNow: "Now",
    pageCheckInstead: "Instead",
    pageCheckAffects: (n: number) => `Should affect ${n} prompt${n === 1 ? "" : "s"} you were not named in`,
    pageCheckRivals: "Competitors already doing this",
    pageCheckWrittenBelow: "Written from the audit",
    /* The "which page" advice moved up next to the field, so this no longer
       repeats it two lines below. */
    pageCheckNotChecked: "Not checked yet.",
    backToDashboard: "Back to dashboard",
    catTechnical: "Technical",
    catContent: "Content improving",
    catKeywords: "Keywords to add",
    noRecsYet: "Nothing here from this audit.",
    areaFix: "Fix",
    areaFixDesc: "Changes to pages you already have. Cheapest to do and the fastest to show up in an answer.",
    areaBuild: "Build",
    areaBuildDesc: "Pages that do not exist yet, for questions you are losing because there is nothing to cite.",
    areaInfluence: "Influence",
    areaInfluenceDesc: "Places you do not own but models read anyway. Slowest to move and the hardest for a competitor to copy.",
    recWhy: "Why",
    effortEasy: "Easy",
    effortMedium: "Medium effort",
    effortHard: "Hard",
    menuPageCheck: "Your page",
    menuKeywords: "Keyword research",
    menuFix: "Fix",
    menuBuild: "Build",
    menuInfluence: "Influence",
    infTitle: "Where the models actually look",
    infSub: "The pages behind the answers in this audit, grouped by how much say you have over what is on them.",
    infRun: "Open these pages and check",
    infNotChecked: (pages, domains) =>
      `${pages} page${pages === 1 ? "" : "s"} across ${domains} domain${domains === 1 ? "" : "s"}. We open each one and look for your name and your competitors'.`,
    infSummary: (gaps, present, total) =>
      gaps === 0
        ? `No page we could read names a competitor without naming you. You are on ${present} of ${total}.`
        : `Competitors are named on ${gaps} page${gaps === 1 ? "" : "s"} of ${total} where you are not. You are on ${present}.`,
    infYouHere: "You are on this page already.",
    /* The sentence the whole section exists for, so it gets said
       plainly rather than reusing the overview's footnote. */
    infRivalsNotYou: (names) => `Named here: ${names}. You are not.`,
    /* The short form of citedTimes above. That one is a sentence and reads
       well on its own; this sits inline after a page title, where the count
       has to be taken in at a glance rather than read out. */
    citedShort: (n) => `${n}×`,
    grpNamed: "Pages that name you or a rival",
    grpNamedDesc: "Someone from your list is on these. This is where the answers come from, and where a gap is worth closing.",
    grpPassed: "Pages the model read on the way",
    /* Not "background". The group collects the pages where we found nobody,
       which includes the pages where we looked badly. */
    grpPassedDesc: "Nobody from your list was found here. Either the model drew on them for context, or the name is there in a form we did not match.",
    tierShort: { 1: "someone else decides", 2: "you can post here", 3: "yours" },
    youAndRivals: (names) => `You are here. So are: ${names}.`,
    askedFor: (n) => `Cited for ${n === 1 ? "the question" : `${n} questions`}:`,
    csvSources: (n) => `Download all ${n} sources (CSV)`,
    csvYes: "yes",
    csvNo: "no",
    csvUnreadable: "page could not be read",
    /* Not "no". Only the most-cited pages are opened, and a blank or a "no"
       on the rest would be a claim about pages nobody looked at. */
    csvNotChecked: "not checked",
    csvAnswered: "answered",
    csvPrompts: "Download all prompts",
    csvNoAnswer: "no answer",
    csvNoSummary: "no summary drawn",
    oppTitle: "Where a mention would do the most work",
    oppSub: "Pages the models read to answer these questions, with a competitor named on them and you absent — most-cited first. Whether a mention can actually be had on any of them is a separate question this audit cannot answer: the order is what the models lean on, not what is easy to get.",
    oppLine: (cited, names) => `cited ${cited}× · named here: ${names}. You are not.`,
    infTier1: "Tier 1 — someone else decides",
    infTier1Desc: "Press, directories and industry sites. Slowest to move, and the hardest thing here for a competitor to copy.",
    infTier2: "Tier 2 — you can post there today",
    infTier2Desc: "Communities and platforms that need nobody's permission. Faster, and the models read them.",
    infTier3: "Tier 3 — yours already",
    infTier3Desc: "Your own pages. Nothing to influence: a model citing these is reading you directly.",
    fgTitle: "What shape of page gets quoted here",
    fgSub: "Every page a model cited in this audit, sorted into the kind of page it is. Classified from the title and the address, so the pages behind each row are shown with it.",
    fgNotYet: "Run the source check under Influence first — this reads the same pages.",
    fgWaiting: "Opening the pages…",
    fgSummary: (names) => `Models quote these formats here and nothing of yours is in them: ${names}.`,
    fgNoGaps: "You appear in every format a model quoted here.",
    fgCount: (total, yours) =>
      yours === 0
        ? `${total} page${total === 1 ? "" : "s"} cited, none of them yours`
        : `${total} page${total === 1 ? "" : "s"} cited, you are on ${yours}`,
    fgFootnote: "The shape is read from the title and the address, not from the page itself, so treat a single row as a prompt to look rather than as a verdict.",
    fgNames: {
      listicle: "Lists and roundups", comparison: "Comparisons", review: "Reviews",
      video: "Video", guide: "Guides and how-tos", discussion: "Discussion threads",
      media: "Press and articles", directory: "Directories and catalogues",
      competitor: "A competitor's own site",
      other: "Everything else",
    },
    dgTitle: "Branded searches nobody has answered",
    dgSub: "What someone who already knows your name types next. These land on a page about you that is usually not yours, which is why they sit here and not under Build.",
    dgRun: "Look up the volumes",
    dgNotRun: (n, market) => `${n} phrases, checked against ${market}. This is a paid lookup, about ten cents.`,
    dgSummary: (withVolume, total) =>
      `${withVolume} of ${total} phrases have measurable demand behind them.`,
    dgNoData: (market) =>
      `No volume came back for any phrase in ${market}. That is a gap in the data source, not a finding about demand: Google stopped selling ads in Russia in March 2022, so Google Ads has no Russian location to report on. Treat this panel as unavailable for this market rather than as an answer.`,
    pageCheckUrlHint: "Usually the product page, not the homepage — a product competes as a page, so that is the page a model either cites or does not.",
    high: "High priority",
    medium: "Medium priority",
    low: "Low priority",
    uncoveredTitle: "Prompts you don't cover",
    uncoveredSub: (n) => `${n} prompts where competitors show up and you don't`,
    uncoveredEmpty: "You're covered on every prompt we checked — nice work.",
    mentionedBy: (names) => `Mentioned: ${names}`,
    withLink: "with link",
    withoutLink: "no link",
    covered: "Covered",
    notCovered: "Not covered",
    modelFailed: (names: string) => `${names} didn't respond during this audit — the numbers below are incomplete.`,
    modelPartial: (items: string) => `Some prompts went unanswered: ${items}. The score divides by answers received, so it is not skewed — the sample behind those models is simply smaller.`,
    /* Named no engine until now, except Google's — written when AI Overview
       was the only model that could come back with nothing to read. Copilot
       can too, and the sentence then explained a Bing result by describing
       what Google does. */
    modelAbsent: (items: string) => `Nothing to measure on some queries: ${items}. Search engines don't draw a summary for every query, and where there is none nobody is cited — not you, not a competitor. Those queries stay out of the score rather than counting against you.`,
    retryModels: "Ask them again",
    retryModelsBusy: "Asking…",
    retryModelsHint: "Only the unanswered prompts are asked again. Everything already measured stays as it is.",
    modelsNotMeasured: (names) =>
      `Not measured in this audit: ${names}. They can be added without running it again.`,
    addModelsCta: "Add to this audit",
    addModelsHint: "Only the new model's prompts are bought; everything already measured stays.",
    retryModelsFailed: "Could not reach them this time. The audit is unchanged.",
    sourcesTitle: "Where AI looks for answers",
    menuProjects: "← My projects",
    menuHide: "Hide the menu",
    menuShow: "Show the menu",
    menuScore: "Score",
    menuRivals: "Competitors",
    menuSov: "Share of voice",
    sovTitle: "Share of voice",
    sovSub: (yours, total, brands) =>
      `${yours} of ${total} brand mentions across the answers, among ${brands} brands named`,
    sovNobody: "No brand was named in any answer, so there is no share to divide.",
    sovDenominator: "Counted over every brand the models named — your competitors and the ones they brought up unprompted. Counting only the competitors you track would give a higher number that measured your own form rather than the market.",
    menuCovered: "Covered topics",
    menuSources: "Sources",
    menuHistory: "History",
    menuCitations: "Sources by question",
    menuRecs: "Recommendations",
    sourcesSummary: (n) => `${n} source${n === 1 ? "" : "s"} shaped these answers.`,
    /* No longer "all". Only the most-cited pages are opened, so the count is
       of what was checked — saying "all" of a number smaller than the list
       beside it is the kind of small lie that costs a reader their trust in
       the big numbers too. */
    sourcesChecked: (n, present) =>
      present === 0
        ? `Checked ${n} site${n === 1 ? "" : "s"}. None of them mention you.`
        : `Checked ${n} site${n === 1 ? "" : "s"}. ${present} mention${present === 1 ? "s" : ""} you.`,
    sourcesRun: "Check which of them mention you →",
    sourcesRunning: "Opening pages…",
    sourcesRunningN: (n) => `Opening ${n} page${n === 1 ? "" : "s"}, about ${Math.max(3, Math.round(n * 0.6))}s…`,
    sourcesProgress: (done, total) => `Checked ${done} of ${total}…`,
    rivalsOnPage: (names) => `on this page: ${names}`,
    noRivalsOnPage: "nobody from your list is on this page",
    pageUnreadable: "could not be read",
    citedTimes: (n) => `Cited ${n} time${n === 1 ? "" : "s"} across this audit`,
    openDomain: "Show the pages",
    sourcesFailed: "Could not reach the checker. Try again in a moment.",
    andMore: (n) => `+${n} more`,
    inPost: "in the post",
    inComment: "in a comment",
    ofTotal: (a, b) => `${a} of ${b}`,
    wholeBarAvailable: "the whole bar is available",
    competitorsTitle: "Prompts your competitors answer",
    competitorsSub: (n) => `${n} prompt${n === 1 ? "" : "s"} where they appear and you don't.`,
    colPrompt2: "Prompt",
    colVolume: "Google volume",
    kwTitle: "Keyword research",
    kwSub: "Demand and ranking difficulty for phrases you are considering, before deciding which to go after.",
    kwLabel: "One phrase per line",
    kwPlaceholder: "ai visibility tracking\nbrand monitoring for llms\ngeo agency",
    kwRun: "Look up",
    kwRunning: "Looking up…",
    kwFailed: "Could not look those up. Try again.",
    kwColKeyword: "Phrase",
    kwFullTool: "Open the full tool",
    volumeDerived: "This figure is for the search phrase shown, not for the prompt. Nobody types the prompt into Google.",
    volumeExact: "This figure is for the prompt itself, which was short enough to ask about.",
    clTitle: "Demand by cluster",
    clSub: "How much search demand sits behind each group of questions, relative to each other in this audit.",
    clNoData: "No volume data for this cluster. Unknown demand, which is not the same as none.",
    clBarTitle: "Relative to the busiest cluster in this audit. Based on the prompts short enough for the keyword API to answer.",
    clNoVolume: "no data",
    clNamedShort: (named, answers) => `named in ${named} of ${answers}`,
    promptTypes: {
      comparison: "Comparison", commercial: "Commercial", problem: "Problem",
      technical: "Technical", vertical: "Industry", tracked: "Tracked",
      custom: "Your own", other: "Other",
    },
    waitPageCheck: [
      "Opening your page",
      "Reading robots.txt",
      "Opening the competitors' pages",
      "Comparing what each one declares",
    ],
    waitAddPrompts: (models) => [
      "Sending the new prompts",
      `Waiting on ${models}`,
      "Looking for your name in each answer",
      "Recounting the score",
    ],
    kwColDifficulty: "Difficulty",
    kwColCpc: "CPC",
    kwDifficultyTitle: "0-100, the chance of reaching Google's organic top ten. Not the advertiser competition that comes with search volume — a different number that is often confused with this one.",
    kwCpcTitle: "What advertisers pay per click. A rough read on how commercial the phrase is.",
    kwTooLong: "too long to look up",
    kwMarket: "Market",
    kwFootnote: (market) => `Google data for ${market}. Volume differs a lot between markets, so the figures above mean nothing without it. A dash means Google has no data for that phrase, or it was over the 10-word limit — neither is zero.`,
    volumeTitle: "Monthly Google searches for this exact phrase. Not how often an AI is asked it — nobody publishes that.",
    volumeMissing: "Either the phrase is too long for the keyword API, or Google has no data for it. Not zero.",
    colAnswer: "Answer",
    colMentions: "Mentions",
    noVolume: "—",
    showMore: "more",
    selectedCount: (n) => `${n} prompt${n === 1 ? "" : "s"} selected`,
    trackHint: "We'll track these and tell you when you start appearing",
    trackButton: "Get these queries too →",
    trackSaving: "Saving…",
    trackSaved: "Tracked. We'll check these on your next audit.",
    trackFailed: "Could not save. Try again.",
    lockedRow: "Paid plans",
    openAnswer: "Read the full answer",
    trackedTitle: "Prompts you are tracking",
    trackedEmpty: "Nothing tracked yet. Pick prompts above and they will run in every audit.",
    addedOn: (d: string) => `Tracked since ${d}`,
    alsoNamed: "also named",
    unknownCategory: "We could not work out which market you compete in, so the prompts below are generic.",
    unknownCategoryWhy: (reason) =>
      reason ? `We tried to read your website but ${reason}. Add a short description and run the audit again.`
             : "Add a short description of what you do and run the audit again.",
    youAppearShort: "mentioned",
    youDontAppearShort: "no mention",
    closeAnswer: "Hide",
    seeAiResponse: "See what AI answered",
    hideAiResponse: "Hide answer",
    citedDomains: "Sources the model read",
    unnamedSources: "pages Google linked through a wrapper and would not name",
    noAnswerCaptured: "This model didn't return an answer for this prompt.",
    youAppear: "You appear",
    youDontAppear: "You don't appear",
    runProvenance: (model, date) => `${model} API · ${date}`,
    responseHeading: "Model response",
  },
  ru: {
    back: "Назад",
    lastRun: "Последний запуск: сегодня",
    aiVisibilityScore: "AI visibility score",
    vsCompetitorsAvg: (n) => `в среднем у конкурентов ${n}%`,
    mentionRateSub: (named, answers) => `вас называют в ${named} из ${answers} полученных ответов`,
    citationsCard: "Цитирования",
    citationsCardSub: (pct) => `назвали и дали ссылку на ваш сайт · ${pct}% ответов`,
    mentionsNoLinkCard: "Упоминания без ссылки",
    mentionsNoLinkSub: (pct) => `назвали, но ссылки на вас нет · ${pct}% ответов`,
    bingSearchCard: "Видимость в поиске Bing",
    bingSearchSub: (named, answers) =>
      `назвали в ${named} из ${answers} сводок Copilot`,
    bingSearchAbsent: (absent, asked) =>
      `Bing не нарисовал сводку на ${absent} из ${asked} запросов`,
    bingSearchNote: "Меряется по короткой поисковой фразе за промптом, а не по самому промпту: сводка Copilot — поисковая поверхность и отвечает на поисковые запросы. Это другой вопрос, чем задавали ассистентам, поэтому цифра стоит рядом со счётом выше, а не внутри него.",
    askedAs: (q) => `в Bing напечатали «${q}»`,
    subQueries: "Яндекс искал:",
    proOnly: "Pro",
    proTooltip: "Доступно на платных тарифах",
    modelSilentTooltip: "Спросили по всем промптам этого прогона — измерять оказалось нечего.",
    comparedTo: "Как вы выглядите на фоне конкурентов",
    seeUncovered: "Смотреть непокрытые промпты",
    you: "вы",
    howToFix: "Как это исправить →",
    landscapeTitle: "Конкурентный ландшафт",
    landscapeSub: "Назвали со ссылкой на сайт против назвали без ссылки",
    landscapeLegend: "Верхняя полоса — со ссылкой · нижняя — без ссылки · числа это количество из полученных ответов",
    landscapeCited: (n, a) => `Со ссылкой в ${n} из ${a} ответов`,
    landscapeBare: (n, a) => `Без ссылки в ${n} из ${a} ответов`,
    bestCoveredTitle: "Лучше всего покрытые темы",
    allPromptsTitle: "Все промпты",
    allPromptsSub: "Все промпты этого прогона, кого бы ни назвали. Разверни любой, чтобы прочитать ответ каждой модели и её источники.",
    bucketOfAll: (n, total) => `${n} из ${total} промптов этого прогона.`,
    seeAllPrompts: "Показать все",
    bestCoveredEmpty: "Пока нет уверенно покрытых тем.",
    seeCompetitorsDoBetter: "Смотреть, где конкуренты лучше →",
    openTitle: "Промпты, которые никто не занял",
    openSub: (n) => `${n} промптов, где не назвали ни вас, ни указанных вами конкурентов.`,
    openEmpty: "В каждом промпте кого-то назвали. Свободной земли в этом наборе нет.",
    seeOpenPrompts: "Смотреть промпты, которые никто не занял →",
    seeResultsWithPrompts: "Смотреть промпты",
    distributionTitle: "Распределение по моделям",
    modelPerformance: "Какая модель работает лучше",
    history: "История видимости",
    historyChange: "к прошлому аудиту",
    historyNotEnough: "Пока недостаточно данных",
    historyNotEnoughSub: "Запустите ещё несколько аудитов этого бренда — и здесь появится динамика.",
    platformEventsHeading: "Рядом с этим прогоном платформы что-то меняли",
    whatAiSays: "Что AI говорит о вашем бренде",
    whatAiSaysEmpty: "Ни одна модель не назвала вас в этом прогоне — цитировать нечего.",
    seeHowAccurate: "Проверить точность →",
    citationsTable: "Какие источники отвечают на каждый вопрос",
    viewAllCitations: (n) => `Показать все ${n} →`,
    showLess: "Свернуть",
    colPrompt: "Промпт",
    colSV: "Спрос",
    colModel: "Модель",
    colPage: "Цитируемая страница",
    svPending: "—",
    mentionedPrompts: "Промпты, где вас упоминают",
    viewRecommendations: "Смотреть рекомендации",
    addPromptsLink: "Добавить промпты к этому аудиту",
    addPromptsHint: "По одному в строке. Измерятся только новые — за остальные платить снова не придётся.",
    addPromptsPlaceholder: "какая программа лояльности выдерживает чёрную пятницу\nсколько занимает внедрение CDP",
    addPromptsAction: "Измерить и добавить",
    addPromptsRunning: "Измеряем…",
    addPromptsCancel: "Отмена",
    addPromptsFailed: "Не удалось добавить. Попробуйте ещё раз.",
    addPromptsDone: (added, total) => `Добавлено: ${added}. Аудит теперь по ${total} промптам.`,
    addPromptsDates: (first, second) => `Измерено в два приёма — ${first} и ${second} Цифра усредняет оба.`,
    recommendationsTitle: "Рекомендации к действию",
    recommendationsSub: "Приоритетные шаги, чтобы догнать конкурентов",
    pageCheckTitle: "Что на самом деле на вашей странице",
    pageCheckSub: "Прочитано с вашей страницы и сравнено с конкурентами, которых называют. Ниже не советы, а готовые изменения.",
    pageCheckUrlLabel: "Какую страницу проверить?",
    pageCheckRun: "Проверить страницу",
    pageCheckRunning: "Читаем страницу…",
    pageCheckRerun: "Проверить снова",
    pageCheckNoFindings: "На этой странице чинить нечего — категория объявлена там, где нужно, и краулеры до неё доходят.",
    pageCheckFailed: "Не удалось прочитать страницу",
    pageCheckFound: "Что нашли",
    pageCheckWhy: "Почему это важно",
    pageCheckChange: "Изменение",
    pageCheckNow: "Сейчас",
    pageCheckInstead: "Нужно",
    pageCheckAffects: (n: number) => `Должно повлиять на ${n} ${n === 1 ? "запрос" : n < 5 ? "запроса" : "запросов"}, где вас не назвали`,
    pageCheckRivals: "Конкуренты, у которых это уже сделано",
    pageCheckWrittenBelow: "Составлено по результатам аудита",
    pageCheckNotChecked: "Пока не проверяли.",
    backToDashboard: "Назад к дашборду",
    catTechnical: "Техническое",
    catContent: "Улучшение контента",
    catKeywords: "Ключевые слова",
    noRecsYet: "По этому прогону здесь ничего нет.",
    areaFix: "Исправить",
    areaFixDesc: "Правки на страницах, которые у вас уже есть. Дешевле всего сделать и быстрее всего видно в ответах.",
    areaBuild: "Создать",
    areaBuildDesc: "Страниц пока нет — а вопросы есть, и вы их проигрываете просто потому, что цитировать нечего.",
    areaInfluence: "Повлиять",
    areaInfluenceDesc: "Площадки, которыми вы не владеете, но модели их читают. Двигается медленнее всего и хуже всего копируется конкурентом.",
    recWhy: "Зачем",
    effortEasy: "Легко",
    effortMedium: "Средние трудозатраты",
    effortHard: "Сложно",
    menuPageCheck: "Ваша страница",
    menuKeywords: "Исследование запросов",
    menuFix: "Исправить",
    menuBuild: "Создать",
    menuInfluence: "Повлиять",
    infTitle: "Куда модели смотрят на самом деле",
    infSub: "Страницы, которые стоят за ответами в этом прогоне, сгруппированные по тому, насколько вы можете влиять на их содержимое.",
    infRun: "Открыть эти страницы и проверить",
    infNotChecked: (pages, domains) =>
      `${pages} ${ruPlural(pages, "страница", "страницы", "страниц")} на ${domains} ${ruPlural(domains, "домене", "доменах", "доменах")}. Откроем каждую и поищем ваше имя и имена конкурентов.`,
    infSummary: (gaps, present, total) =>
      gaps === 0
        ? `Ни на одной прочитанной странице конкурент не назван там, где не названы вы. Вы есть на ${present} из ${total}.`
        : `Конкурентов называют на ${gaps} ${ruPlural(gaps, "странице", "страницах", "страницах")} из ${total}, где вас нет. Вы есть на ${present}.`,
    infYouHere: "Вы на этой странице уже есть.",
    infRivalsNotYou: (names) => `Здесь названы: ${names}. Вас — нет.`,
    citedShort: (n) => `${n}×`,
    grpNamed: "Страницы, где названы вы или конкурент",
    grpNamedDesc: "На этих есть кто-то из вашего списка. Отсюда и берутся ответы, и здесь пробел имеет смысл закрывать.",
    grpPassed: "Страницы, которые модель прочла по дороге",
    grpPassedDesc: "Никого из вашего списка здесь не нашлось. Либо модель читала их для контекста, либо имя есть, но в форме, которую мы не распознали.",
    tierShort: { 1: "решает кто-то другой", 2: "можно опубликовать самому", 3: "ваша" },
    youAndRivals: (names) => `Вы здесь есть. И они: ${names}.`,
    askedFor: (n) => `Процитирована по ${n} ${ruPlural(n, "вопросу", "вопросам", "вопросам")}:`,
    csvSources: (n) => `Скачать все ${n} ${ruPlural(n, "источник", "источника", "источников")} (CSV)`,
    csvYes: "да",
    csvNo: "нет",
    csvUnreadable: "страницу не удалось прочитать",
    csvNotChecked: "не проверялась",
    csvAnswered: "ответила",
    csvPrompts: "Скачать все промпты",
    csvNoAnswer: "нет ответа",
    csvNoSummary: "сводки не было",
    oppTitle: "Где упоминание даст больше всего",
    oppSub: "Страницы, которые модели читают, отвечая на эти вопросы: конкурент на них назван, вас — нет. Сверху те, куда модели ходят чаще. Удастся ли там разместиться — отдельный вопрос, на который этот аудит ответить не может: порядок здесь по тому, на что опираются модели, а не по тому, что легче получить.",
    oppLine: (cited, names) => `цитируется ${cited}× · здесь названы: ${names}. Вас — нет.`,
    infTier1: "Tier 1 — решает кто-то другой",
    infTier1Desc: "СМИ, каталоги и отраслевые сайты. Двигается медленнее всего — и конкуренту это скопировать тяжелее всего.",
    infTier2: "Tier 2 — можно опубликовать самому сегодня",
    infTier2Desc: "Сообщества и площадки, где не нужно ничьё разрешение. Быстрее, и модели их читают.",
    infTier3: "Tier 3 — уже ваше",
    infTier3Desc: "Ваши собственные страницы. Влиять не на что: модель здесь читает вас напрямую.",
    fgTitle: "Какой формат страницы здесь цитируют",
    fgSub: "Каждая страница, которую модель процитировала в этом прогоне, разложенная по типу. Тип определяется по заголовку и адресу, поэтому рядом с каждой строкой показаны сами страницы.",
    fgNotYet: "Сначала запустите проверку источников в разделе «Повлиять» — здесь читаются те же страницы.",
    fgWaiting: "Открываем страницы…",
    fgSummary: (names) => `Модели цитируют здесь такие форматы, и ни в одном из них вас нет: ${names}.`,
    fgNoGaps: "Вы присутствуете в каждом формате, который здесь цитировали.",
    fgCount: (total, yours) =>
      yours === 0
        ? `Процитировано ${total} ${ruPlural(total, "страница", "страницы", "страниц")}, ваших среди них нет`
        : `Процитировано ${total} ${ruPlural(total, "страница", "страницы", "страниц")}, вы есть на ${yours}`,
    fgFootnote: "Формат определяется по заголовку и адресу, а не по самой странице, так что отдельная строка — это повод посмотреть, а не приговор.",
    fgNames: {
      listicle: "Подборки и топы", comparison: "Сравнения", review: "Отзывы",
      video: "Видео", guide: "Гайды и инструкции", discussion: "Обсуждения",
      media: "СМИ и статьи", directory: "Каталоги и справочники",
      competitor: "Сайт конкурента",
      other: "Всё остальное",
    },
    dgTitle: "Брендовые запросы, на которые никто не ответил",
    dgSub: "Что набирает человек, который уже знает ваше имя. Такие запросы приводят на страницу о вас — обычно не вашу. Поэтому они здесь, а не в «Создать».",
    dgRun: "Узнать объёмы",
    dgNotRun: (n, market) => `${n} ${ruPlural(n, "фраза", "фразы", "фраз")}, проверка по рынку ${market}. Это платный запрос, около десяти центов.`,
    dgSummary: (withVolume, total) =>
      `У ${withVolume} из ${total} фраз есть измеримый спрос.`,
    dgNoData: (market) =>
      `Ни по одной фразе объём для рынка ${market} не вернулся. Это пробел в источнике данных, а не вывод о спросе: Google прекратил продажу рекламы в России в марте 2022, поэтому у Google Ads нет российской локации. Считайте, что для этого рынка панель недоступна, а не что она ответила.`,
    pageCheckUrlHint: "Обычно это страница продукта, а не главная: продукт конкурирует именно как страница — её модель либо цитирует, либо нет.",
    high: "Высокий приоритет",
    medium: "Средний приоритет",
    low: "Низкий приоритет",
    uncoveredTitle: "Промпты, которые вы не покрываете",
    uncoveredSub: (n) => `${n} промптов, где конкуренты есть, а вас нет`,
    uncoveredEmpty: "Вы покрыты по всем проверенным промптам — отличная работа.",
    mentionedBy: (names) => `Упомянуты: ${names}`,
    withLink: "со ссылкой",
    withoutLink: "без ссылки",
    covered: "Покрыто",
    notCovered: "Не покрыто",
    modelFailed: (names: string) => `${names} не ответил(а) во время аудита — цифры ниже неполные.`,
    modelPartial: (items: string) => `Часть промптов осталась без ответа: ${items}. Score считается от полученных ответов, так что он не искажён — просто выборка по этим моделям меньше.`,
    modelAbsent: (items: string) => `Измерять нечего: ${items}. Поисковики рисуют сводку не на каждый запрос, а где её нет — там не цитируют никого, ни тебя, ни конкурентов. Такие запросы не идут в знаменатель, а не записываются тебе в минус.`,
    retryModels: "Спросить заново",
    retryModelsBusy: "Спрашиваем…",
    retryModelsHint: "Заново спрашиваются только промпты без ответа. Всё уже измеренное остаётся как есть.",
    modelsNotMeasured: (names) =>
      `В этом аудите не измерялись: ${names}. Их можно добавить, не прогоняя аудит заново.`,
    addModelsCta: "Добавить в этот аудит",
    addModelsHint: "Докупаются только промпты новой модели; всё уже измеренное остаётся на месте.",
    retryModelsFailed: "В этот раз достучаться не вышло. Аудит не изменился.",
    sourcesTitle: "Откуда AI берёт ответы",
    menuProjects: "← Мои проекты",
    menuHide: "Скрыть меню",
    menuShow: "Показать меню",
    menuScore: "Оценка",
    menuRivals: "Конкуренты",
    menuSov: "Доля голоса",
    sovTitle: "Доля голоса",
    sovSub: (yours, total, brands) =>
      `${yours} из ${total} упоминаний брендов в ответах, среди ${brands} названных брендов`,
    sovNobody: "Ни один бренд не назван ни в одном ответе — делить нечего.",
    sovDenominator: "Считается по всем брендам, которые назвали модели: и ваши конкуренты, и те, кого модели принесли сами. Если считать только отслеживаемых конкурентов, цифра будет выше — но она измеряла бы вашу форму, а не рынок.",
    menuCovered: "Покрытие",
    menuSources: "Источники",
    menuHistory: "История",
    menuCitations: "По вопросам",
    menuRecs: "Рекомендации",
    sourcesSummary: (n) => `${n} источник(ов) сформировали эти ответы.`,
    sourcesChecked: (n, present) =>
      present === 0
        ? `Проверили ${n} ${ruPlural(n, "сайт", "сайта", "сайтов")}. Ни один вас не упоминает.`
        : `Проверили ${n} ${ruPlural(n, "сайт", "сайта", "сайтов")}. Вас упоминают: ${present}.`,
    sourcesRun: "Проверить, кто из них вас упоминает →",
    sourcesRunning: "Открываем страницы…",
    /* Three plural forms, and the naive "n < 5" test breaks at 21: it would
       print "21 страниц". The tens and hundreds both have to be looked at. */
    sourcesRunningN: (n) => {
      const ten = n % 10, hundred = n % 100;
      const word = ten === 1 && hundred !== 11 ? "страницу"
                 : ten >= 2 && ten <= 4 && !(hundred >= 12 && hundred <= 14) ? "страницы"
                 : "страниц";
      return `Открываем ${n} ${word}, примерно ${Math.max(3, Math.round(n * 0.6))} сек…`;
    },
    sourcesProgress: (done, total) => `Проверено ${done} из ${total}…`,
    rivalsOnPage: (names) => `на этой странице: ${names}`,
    noRivalsOnPage: "никого из вашего списка на этой странице нет",
    pageUnreadable: "не удалось прочитать",
    citedTimes: (n) => {
      const ten = n % 10, hundred = n % 100;
      const word = ten === 1 && hundred !== 11 ? "раз"
                 : ten >= 2 && ten <= 4 && !(hundred >= 12 && hundred <= 14) ? "раза"
                 : "раз";
      return `Процитирован ${n} ${word} за этот аудит`;
    },
    openDomain: "Показать страницы",
    sourcesFailed: "Не удалось связаться с проверкой. Попробуйте ещё раз.",
    andMore: (n) => `+ещё ${n}`,
    inPost: "в посте",
    inComment: "в комментарии",
    ofTotal: (a, b) => `${a} из ${b}`,
    wholeBarAvailable: "вся полоса свободна",
    competitorsTitle: "Промпты, на которые отвечают конкуренты",
    competitorsSub: (n) => `${n} промптов, где есть они и нет вас.`,
    colPrompt2: "Промпт",
    colVolume: "Частотность Google",
    kwTitle: "Подбор запросов",
    kwSub: "Спрос и сложность продвижения по фразам, которые вы рассматриваете, — до того как выбрать, за какие браться.",
    kwLabel: "По одной фразе в строке",
    kwPlaceholder: "отслеживание упоминаний в ai\nмониторинг бренда\ngeo агентство",
    kwRun: "Проверить",
    kwRunning: "Проверяем…",
    kwFailed: "Не удалось проверить. Попробуйте ещё раз.",
    kwColKeyword: "Фраза",
    kwFullTool: "Открыть полный инструмент",
    volumeDerived: "Цифра относится к показанной поисковой фразе, а не к промпту. Промпт в Google никто не набирает.",
    volumeExact: "Цифра относится к самому промпту — он оказался достаточно коротким, чтобы спросить.",
    clTitle: "Спрос по кластерам",
    clSub: "Сколько поискового спроса стоит за каждой группой вопросов — относительно друг друга внутри этого прогона.",
    clNoData: "По этому кластеру нет данных о частотности. Спрос неизвестен — это не то же самое, что его отсутствие.",
    clBarTitle: "Относительно самого крупного кластера в этом прогоне. Считается по промптам, достаточно коротким для API частотности.",
    clNoVolume: "нет данных",
    clNamedShort: (named, answers) => `назвали в ${named} из ${answers}`,
    promptTypes: {
      comparison: "Сравнение", commercial: "Коммерческие", problem: "Проблемные",
      technical: "Технические", vertical: "Отраслевые", tracked: "Отслеживаемые",
      custom: "Свои", other: "Прочие",
    },
    waitPageCheck: [
      "Открываем вашу страницу",
      "Читаем robots.txt",
      "Открываем страницы конкурентов",
      "Сверяем, что каждая из них о себе заявляет",
    ],
    waitAddPrompts: (models) => [
      "Отправляем новые запросы",
      `Ждём ответа: ${models}`,
      "Ищем ваше имя в каждом ответе",
      "Пересчитываем оценку",
    ],
    kwColDifficulty: "Сложность",
    kwColCpc: "CPC",
    kwDifficultyTitle: "0-100, шанс попасть в органический топ-10 Google. Это не «конкуренция», которая приходит вместе с частотностью: та считает рекламодателей, и её постоянно путают с этой.",
    kwCpcTitle: "Сколько рекламодатели платят за клик. Грубая оценка того, насколько фраза коммерческая.",
    kwTooLong: "слишком длинная",
    kwMarket: "Рынок",
    kwFootnote: (market) => `Данные Google по рынку: ${market}. Частотность сильно различается между рынками, так что цифры выше без него ничего не значат. Прочерк значит, что у Google нет данных по фразе или она длиннее 10 слов, — и то и другое не ноль.`,
    volumeTitle: "Сколько раз в месяц эту фразу ищут в Google. Не то же, сколько раз её спрашивают у AI — таких данных не публикует никто.",
    volumeMissing: "Либо фраза слишком длинная для API частотности, либо у Google нет по ней данных. Это не ноль.",
    colAnswer: "Ответ",
    colMentions: "Упоминают",
    noVolume: "—",
    showMore: "ещё",
    selectedCount: (n) => `Выбрано промптов: ${n}`,
    trackHint: "Будем следить за ними и сообщим, когда вы начнёте появляться",
    trackButton: "Хочу быть в этих запросах →",
    trackSaving: "Сохраняем…",
    trackSaved: "Отслеживаем. Проверим при следующем аудите.",
    trackFailed: "Не удалось сохранить. Попробуйте ещё раз.",
    lockedRow: "Платные тарифы",
    openAnswer: "Читать ответ целиком",
    trackedTitle: "Промпты на отслеживании",
    trackedEmpty: "Пока ничего не отслеживается. Выберите промпты выше — они будут проверяться в каждом аудите.",
    addedOn: (d: string) => `На отслеживании с ${d}`,
    alsoNamed: "также названы",
    unknownCategory: "Не удалось определить ваш рынок, поэтому промпты ниже получились общими.",
    unknownCategoryWhy: (reason) =>
      reason ? `Мы пытались прочитать сайт, но ${reason}. Добавьте короткое описание и запустите аудит заново.`
             : "Добавьте короткое описание того, чем вы занимаетесь, и запустите аудит заново.",
    youAppearShort: "упоминание есть",
    youDontAppearShort: "упоминания нет",
    closeAnswer: "Свернуть",
    seeAiResponse: "Смотреть ответ AI",
    hideAiResponse: "Свернуть ответ",
    citedDomains: "Источники, на которые опирался ответ",
    unnamedSources: "страниц Google отдал через обёртку и не назвал",
    noAnswerCaptured: "Эта модель не вернула ответ на этот промпт.",
    youAppear: "Вы есть в ответе",
    youDontAppear: "Вас нет в ответе",
    runProvenance: (model, date) => `${model} API · ${date}`,
    responseHeading: "Ответ модели",
  },
} as const;

/* Every tab the dashboard can show. Whether one is selectable comes from the
   run, not from this list — see ModelSwitcher.

   Claude used to be appended here by hand, as a greyed-out tab for a model the
   backend did not have. It has one now, so the server lists it like every
   other model and the hand-written entry would show it twice. Nothing is
   hardcoded here any more, which is the point: a tab the server does not serve
   is a tab advertising a measurement nobody can run. */
const MODEL_TABS: { key: ModelKey; label: string }[] = [
  { key: "all", label: "All models" },
  ...MODELS.map((m) => ({ key: m.key as ModelKey, label: m.label })),
];

/* What a tab actually measures, where the name alone would overstate it.

   Two of these are search-engine features rather than assistants, and the
   distinction decides how the number should be read: a summary that did not
   appear for a query is not a brand that went unmentioned. Copilot carries the
   sharper caveat — the Copilot app has no public API, so what is measured is
   the Copilot summary on a Bing results page. Same engine, same grounding,
   different surface. Saying so in a tooltip costs nothing and means the first
   customer who asks gets an answer instead of a discovery. */
const MODEL_NOTES: Partial<Record<ModelKey, string>> = {
  ai_overview: "Google's AI Overview, read from the live results page. Google shows one for only some queries.",
  copilot: "Copilot's summary on the Bing results page, not the Copilot app — Microsoft publishes no API for the app. Bing shows a summary for only some queries.",
  ai_mode: "Google's AI Mode — its conversational search, a separate product from the AI Overview block, asked the prompt as written.",
  yandex: "Yandex's generative answer, through Yandex Cloud's Search API. The same engine that answers above the results on yandex.ru, asked through the door Yandex opens to developers — not a capture of the live results page.",
  claude: "Claude through Anthropic's API with web search switched on, which is not the Claude app people use. Sources are the pages the answer cited, not everything the search returned.",
};

function categorize(text: string): "mentions" | "technical" | "content" | "authority" | "keywords" {
  const t = text.toLowerCase();
  if (/keyword/.test(t)) return "keywords";
  if (/schema|robots\.txt|sitemap|llms\.txt|crawl|meta tag|structured data|page speed|indexing|technical/.test(t)) return "technical";
  if (/topical authority|pillar page|comprehensive guide|content cluster|topic cluster/.test(t)) return "authority";
  if (/backlink|press|directory|review site|reddit|forum|off-page|listing|wikipedia|third-party/.test(t)) return "mentions";
  return "content";
}

/* ── What kind of page a model cited ──

   Not every format gets quoted equally. A listicle naming ten products is
   answering the question a model was asked; a press release is not. So the
   useful gap is not "we have no video", it is "every page a model reads for
   this question is a listicle, and you are in none of them".

   Classified from the host, the path and the title, in that order of
   confidence, and the order of the tests matters: "10 лучших систем:
   сравнение" is a listicle that mentions comparing, not a comparison.

   Honest about its own limits — a heuristic on a title cannot be sure, which
   is why the finding is always shown with the pages it was derived from. */
type PageFormat = "listicle" | "comparison" | "review" | "video" | "guide" | "discussion"
  | "media" | "directory" | "competitor" | "other";

/* What the page said it was, in schema.org markup the site publishes for
   Google, mapped onto the shapes this screen talks in.

   It is a stronger signal than anything guessable from a URL, and it is the
   only honest way to call something press: a list of publications would be
   wrong about every one not on it, and wrong in silence. */
const DECLARED_FORMAT: Record<string, PageFormat> = {
  article: "media",
  list: "listicle",
  video: "video",
  discussion: "discussion",
  faq: "guide",
  listing: "directory",
};

/* Words that mark a catalogue rather than an article about one. Kept narrow:
   "directory" and "каталог" are unambiguous, while "listing" alone appears in
   half the property and job pages on the web. */
const DIRECTORY_WORDS = new RegExp(
  "(^|[^\\p{L}])(directory|catalogue|catalog|listings|каталог|справочник|реестр)", "iu");

/* Hosts where the host IS the format. Deliberately short: vc.ru and habr.com
   are not here, because they carry articles of every shape and classifying
   them by host would file a comparison review as a discussion. */
const FORMAT_HOSTS: [string, PageFormat][] = [
  ["youtube.com", "video"], ["youtu.be", "video"], ["rutube.ru", "video"], ["vimeo.com", "video"],
  ["otzovik.com", "review"], ["irecommend.ru", "review"], ["g2.com", "review"],
  ["capterra.com", "review"], ["trustpilot.com", "review"], ["startpack.ru", "review"],
  ["reddit.com", "discussion"], ["quora.com", "discussion"], ["stackoverflow.com", "discussion"],
];

/* `\b` in JavaScript is defined on [A-Za-z0-9_], so `\bотзыв\b` matches
   nothing: the edge between a Cyrillic letter and a space is not a word
   boundary by that definition. Every Russian pattern written that way is dead
   on arrival — and silently, since a dead pattern just files the page under
   "everything else". For an audit in Russian that would have been the whole
   panel. Boundaries are spelled out with \p{L} instead.

   STEM carries a leading boundary only, because Russian inflects and the
   ending is the part that varies: "сравнени" has to reach сравнение,
   сравнения and сравнению. WORD closes both ends, for short English words
   that otherwise appear inside longer ones — "vs" inside "Versatile". */
const STEM = (alts: string) => new RegExp(`(^|[^\\p{L}])(${alts})`, "iu");
const WORD = (alts: string) => new RegExp(`(^|[^\\p{L}])(${alts})(?![\\p{L}])`, "iu");

const FORMAT_WORDS: [RegExp, PageFormat][] = [
  /* A count is the strongest signal there is, and the one she found by hand:
     competitors sat in four listicles out of four. Counted only where it is
     actually a list — at the start of the title, or next to a top/лучшие
     marker. "на 2 млн клиентов" is a number in a sentence, not a listicle. */
  [/^\s*(top\s+|топ[\s-]*)?\d{1,2}\s+\p{L}/iu, "listicle"],
  [/(^|[^\p{L}])(top|топ)[\s-]*\d{1,2}(?![\d])/iu, "listicle"],
  [/\d{1,2}\s+(лучш|best)/iu, "listicle"],
  [STEM("подборка|подборки|рейтинг\\s*\\d"), "listicle"],

  [WORD("vs|versus"), "comparison"],
  [STEM("сравнени|сравнить|сравнива|сопоставл|альтернатив|comparison|compared|alternative"), "comparison"],

  [STEM("отзыв|рецензи|рейтинг|review"), "review"],

  [WORD("как|how"), "guide"],
  [STEM("how[-\\s]to|guide|гайд|инструкц|пошагов|чек[-\\s]?лист|checklist|tutorial"), "guide"],

  [STEM("forum|форум|обсужден|thread"), "discussion"],
];

function formatOf(url: string, title: string,
                  declared = "", rivalDomains: string[] = []): PageFormat {
  let host = "", path = "";
  try {
    const u = new URL(url);
    host = u.hostname.replace(/^www\./, "").toLowerCase();
    path = decodeURIComponent(u.pathname).toLowerCase();
  } catch { /* a malformed URL still has a title */ }

  /* First, because it outranks everything else about the page. A competitor's
     own site being cited is not a place to go and get mentioned — it is the
     competitor winning — and filing it as a "guide" because the title says
     "how to" would put it in a list of opportunities it does not belong in. */
  if (host && rivalDomains.some((d) => d && (host === d || host.endsWith(`.${d}`)))) {
    return "competitor";
  }

  const byHost = FORMAT_HOSTS.find(([h]) => host === h || host.endsWith(`.${h}`));
  if (byHost) return byHost[1];

  // Title first, path second: a slug is abbreviated and a title is written for
  // a reader, which is also what the model read.
  const haystack = `${title} ${path.replace(/[-_/]+/g, " ")}`;

  /* Before the declared type, not after. A page can declare ItemList and be a
     "top 10" article, and the words say which of the two a reader would call
     it; schema.org is the better witness to what a page IS, and these words
     are the better witness to what it is FOR. */
  for (const [re, fmt] of FORMAT_WORDS) if (re.test(haystack)) return fmt;

  if (declared && DECLARED_FORMAT[declared]) return DECLARED_FORMAT[declared];
  if (DIRECTORY_WORDS.test(haystack)) return "directory";
  return "other";
}

/* Russian has three plural forms and the naive `n < 5` test breaks at 21 —
   it ships "21 страниц". Both the tens and the hundreds have to be looked at,
   because 11–14 are the exception to the rule the tens digit implies. */
const ruPlural = (n: number, one: string, few: string, many: string) => {
  const ten = n % 10, hundred = n % 100;
  if (ten === 1 && hundred !== 11) return one;
  if (ten >= 2 && ten <= 4 && !(hundred >= 12 && hundred <= 14)) return few;
  return many;
};

/* ── Where a cited page sits, and therefore what you can do about it ──

   Three tiers, and the line between them is who decides what goes on the page:

     1  someone else's editorial call — press, directories, industry sites.
        Slowest to move and the hardest for a competitor to copy.
     2  you can publish there today without anyone's permission.
     3  your own domain. Nothing to influence; the model already reads you.

   The membership test for tier 2 is that second sentence, which is why social
   networks are in it and a trade magazine is not. The list is explicit rather
   than clever: a heuristic on "forum" in the hostname would put every
   `forum.vendor.com` support site in the wrong tier. */
const TIER2_HOSTS = [
  "reddit.com", "quora.com", "youtube.com", "youtu.be", "medium.com",
  "substack.com", "stackoverflow.com", "stackexchange.com", "github.com",
  "linkedin.com", "facebook.com", "instagram.com", "tiktok.com",
  "x.com", "twitter.com", "t.me", "telegram.me",
  // RU equivalents, because the market a run is scored in is usually RU here.
  "habr.com", "vc.ru", "dzen.ru", "pikabu.ru", "livejournal.com",
  "vk.com", "ok.ru", "dtf.ru", "yaplakal.com", "otzovik.com", "irecommend.ru",
];

function tierOf(domain: string, brandDomain: string): 1 | 2 | 3 {
  const d = domain.replace(/^www\./, "").toLowerCase();
  const mine = (brandDomain || "").replace(/^www\./, "").toLowerCase();
  // Subdomains count as yours: docs.acme.com is still a page you control.
  if (mine && (d === mine || d.endsWith(`.${mine}`))) return 3;
  if (TIER2_HOSTS.some((h) => d === h || d.endsWith(`.${h}`))) return 2;
  return 1;
}

/* The model is asked for four labelled fields per recommendation. Until now
   only PRIORITY was pulled out and the rest was printed as it arrived, so a
   recommendation read as a wall with "ACTION:" and "WHY:" buried inside it.

   Parsing is deliberately forgiving. The labels come back bolded some runs and
   bare others, a field sometimes wraps onto the next line, and occasionally the
   format is ignored altogether — in which case the whole block is the action,
   which is still the useful half. */
/* Asterisks are allowed on both sides of the colon. The model bolds these as
   `**ACTION:**` — the stars sit after the colon, not around the word — so a
   pattern that only expected `**ACTION**:` left a `**` at the front of every
   bolded line. Values get the same treatment, because a bolded value is the
   next thing it does. */
const REC_FIELD = /^\s*\**\s*(PRIORITY|ACTION|WHY|EFFORT)\s*\**\s*:\s*\**\s*/i;
const unbold = (s: string) => s.replace(/\*\*/g, "").trim();

type ParsedRec = { priority: string; action: string; why: string; effort: string };

function parseRec(raw: string, t: Strings): ParsedRec {
  const f: Record<string, string> = {};
  let current = "";
  for (const line of raw.split("\n")) {
    const m = line.match(REC_FIELD);
    if (m) {
      current = m[1].toUpperCase();
      f[current] = line.slice(m[0].length).trim();
      continue;
    }
    const rest = line.trim();
    if (!rest) continue;
    // A wrapped field belongs to the label above it; text before any label at
    // all is the model answering in prose, which is an action by default.
    const target = current || "ACTION";
    f[target] = `${f[target] || ""} ${rest}`.trim();
  }

  const pick = (value: string, map: Record<string, string>, fallback: string) => {
    const key = (value || "").toLowerCase();
    for (const [needle, label] of Object.entries(map)) {
      if (key.includes(needle)) return label;
    }
    return fallback;
  };

  return {
    priority: pick(f.PRIORITY, { high: t.high, medium: t.medium, low: t.low }, t.low),
    action: unbold(f.ACTION || raw),
    why: unbold(f.WHY || ""),
    // No effort stated is left blank rather than guessed — an invented "Easy"
    // is the kind of number that gets planned around.
    effort: pick(f.EFFORT, { easy: t.effortEasy, hard: t.effortHard, medium: t.effortMedium }, ""),
  };
}

/* ────────────────────────────────────────────────────────────────
   Small building blocks
   ──────────────────────────────────────────────────────────────── */

/* One nav, two screens. The overview had this inline and the recommendations
   page — the longer of the two — had no way to move around it at all. */
type NavItem =
  | { kind: "anchor"; id: string; label: string }
  | { kind: "link"; href: string; label: string };

function SideNav({ items, open, toggle, t, onProjects }: {
  items: NavItem[]; open: boolean; toggle: () => void; t: Strings; onProjects?: () => void;
}) {
  return (
    /* Hidden below lg — at phone width a fixed column would eat the page it is
       meant to help you read. */
    <nav className={`hidden shrink-0 lg:block ${open ? "w-44" : "w-8"}`}>
      <div className="sticky top-24 space-y-0.5">
        {/* Three lines, always in the same spot whether the nav is open or
            shut, so closing it does not make the way back disappear. */}
        <button
          onClick={toggle}
          aria-expanded={open}
          aria-label={open ? t.menuHide : t.menuShow}
          title={open ? t.menuHide : t.menuShow}
          className="mb-2 flex h-7 w-8 items-center justify-center rounded-lg text-neutral-400 hover:bg-neutral-100 hover:text-neutral-900"
        >
          <span className="flex flex-col gap-[3px]">
            <span className="block h-[1.5px] w-3.5 rounded bg-current" />
            <span className="block h-[1.5px] w-3.5 rounded bg-current" />
            <span className="block h-[1.5px] w-3.5 rounded bg-current" />
          </span>
        </button>

        {open && onProjects && (
          <>
            <button
              onClick={onProjects}
              className="block w-full rounded-lg px-3 py-1.5 text-left text-xs font-medium text-neutral-900 hover:bg-neutral-100"
            >
              {t.menuProjects}
            </button>
            <div className="!my-2 border-t border-neutral-100" />
          </>
        )}

        {open && items.map((item) => (
          <a
            key={item.kind === "anchor" ? item.id : item.href}
            href={item.kind === "anchor" ? `#${item.id}` : item.href}
            className="block rounded-lg px-3 py-1.5 text-xs text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900"
          >
            {item.label}
          </a>
        ))}
      </div>
    </nav>
  );
}

function ModelSwitcher({ tab, setTab, t, ran, silent }: { tab: ModelKey; setTab: (m: ModelKey) => void; t: Strings; ran: ModelName[]; silent: ModelName[] }) {
  return (
    <div className="flex flex-wrap gap-1 rounded-xl border border-neutral-150 bg-neutral-50/60 p-1">
      {MODEL_TABS.map((m) => {
        const active = tab === m.key;
        // Availability follows the run, not a constant. A model the backend has
        // started running would otherwise still show as locked.
        const available = m.key === "all" || ran.includes(m.key as ModelName);
        if (!available) {
          /* A model that ran and came back with nothing is not a model behind
             a paywall, and a padlock says the second. Copilot ran on this
             account, was asked all ten prompts, and drew a summary for none —
             the tab offered to upgrade. Greyed out either way, because there
             is nothing to show inside it, but the reason has to be the true
             one. */
          const wasAsked = silent.includes(m.key as ModelName);
          return (
            <button key={m.key} type="button" title={wasAsked ? t.modelSilentTooltip : t.proTooltip} disabled className="flex cursor-not-allowed items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium text-neutral-300">
              {m.label}
              {!wasAsked && <Lock className="h-3 w-3" />}
            </button>
          );
        }
        return (
          <button key={m.key} type="button" onClick={() => setTab(m.key)} title={MODEL_NOTES[m.key]} className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${active ? "bg-neutral-900 text-white" : "text-neutral-500 hover:text-neutral-900"}`}>
            {m.label}
          </button>
        );
      })}
    </div>
  );
}

type HistoryPoint = { created_at: string; visibility_score: number };

function useVisibilityHistory(brand: string) {
  const [points, setPoints] = useState<HistoryPoint[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) { if (!cancelled) setPoints([]); return; }
        const { data, error } = await supabase
          .from("audits")
          .select("created_at, visibility_score")
          .eq("user_id", user.id)
          .eq("brand", brand)
          .not("visibility_score", "is", null)
          .order("created_at", { ascending: true })
          .limit(30);
        if (error) throw error;
        if (!cancelled) setPoints((data as HistoryPoint[]) ?? []);
      } catch {
        if (!cancelled) setPoints([]);
      }
    })();
    return () => { cancelled = true; };
  }, [brand]);
  return points;
}

/* Phrase a finding in the reader's language from the facts the backend sent.
   Falls back to the backend's English whenever an id is unknown or the facts
   are missing, so a new check added server-side still renders. */
/* Model names stay in Latin script — they are product names, and a transliterated
   "Джемини" would be harder to recognise, not easier. */
const MODEL_RU = (key: string) =>
  MODELS.find((m) => m.key === key)?.label ?? (key === "ai_overview" ? "AI Overview" : key);

function localizeFinding(f: PageFinding, lang: Lang): { title: string; found: string; why: string } {
  if (lang !== "ru" || !f.facts) return { title: f.title, found: f.found, why: f.why };
  const x = f.facts as Record<string, never>;
  const plural = (n: number, one: string, few: string, many: string) => {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
  };
  const FIELD_RU: Record<string, string> = {
    title: "title", H1: "H1", "meta description": "meta description",
  };
  switch (f.id) {
    case "self_declaration": {
      const n = Number(x.body_occurrences) || 0;
      const missing = (x.missing as unknown as string[] | undefined) || [];
      const names = missing.map((m) => FIELD_RU[m] || m);
      // Собранная через «но» фраза держится только на противопоставлении: при
      // нуле в теле «встречается 0 раз, но отсутствует в title» противопоставляет
      // отсутствие отсутствию. Ноль — отдельная формулировка.
      const found =
        n > 0
          ? `«${x.term}» встречается в тексте ${n} ${plural(n, "раз", "раза", "раз")}, но отсутствует в ${names.join(", ")}.`
          : missing.length === 3
            ? `«${x.term}» не встречается на странице нигде — ни в title, ни в H1, ни в meta description, ни в тексте.`
            : `«${x.term}» отсутствует в ${names.join(" и ")} и не встречается в тексте.`;
      return {
        title: "Страница не объявляет категорию, в которой конкурирует",
        found,
        why: "Отвечая на категорийный вопрос, модель опирается на то, чем страница себя объявляет, а не на то, сколько раз фраза встретилась ниже по тексту. Частота в теле страницы и в кейсах не заменяет title, H1 и описание — страница с втрое меньшим числом упоминаний выигрывает, если ведёт этими тремя.",
      };
    }
    case "question_content": {
      const own = Number(x.own_questions) || 0;
      const lost = Number(x.lost_questions) || 0;
      return {
        title: "Нет контента в форме вопросов для тех вопросов, которые вы проигрываете",
        found: `Заголовков в форме вопроса на странице: ${own}${x.has_faq_schema ? "" : ", разметки FAQPage нет"}. Из запросов, где вас не назвали, ${lost} ${plural(lost, "сформулирован", "сформулированы", "сформулированы")} как вопрос.`,
        why: "Отвечая на вопрос, модель предпочитает фрагмент, который сам является этим вопросом с ответом под ним. Текст, содержащий ответ, но нигде не задающий вопрос, извлекается хуже — поэтому FAQ обходит страницу, написанную лучше, но без него.",
      };
    }
    case "ai_crawlers": {
      const blocked = (x.blocked as unknown as string[] | undefined) || [];
      const unnamed = Number(x.unnamed) || 0;
      return {
        title: blocked.length ? "ИИ-краулеры заблокированы на этой странице" : (unnamed === Number(x.total_agents) ? "В robots.txt не назван ни один ИИ-краулер" : "У части ИИ-краулеров нет собственных правил"),
        found: (blocked.length ? `Заблокированы: ${blocked.join(", ")}. ` : "") +
               ((): string => {
                 /* The pairing of a blocked crawler with that model's own
                    figure. Built from the numbers, not translated. */
                 const e = x.evidence as unknown as {
                   blocked_model: string; blocked_named: number; blocked_answers: number;
                   allowed_model: string; allowed_named: number; allowed_answers: number;
                 } | undefined;
                 if (!e || !e.blocked_model) return "";
                 return `По этому прогону ${MODEL_RU(e.blocked_model)} называет вас в ${e.blocked_named} из ${e.blocked_answers}, а ${MODEL_RU(e.allowed_model)} — в ${e.allowed_named} из ${e.allowed_answers}, и её краулер вы пускаете. `;
               })() +
               (unnamed ? `У ${unnamed} ${plural(unnamed, "краулера", "краулеров", "краулеров")} нет собственных правил, они попадают под общую группу. ` : "") +
               (x.has_sitemap ? "" : "Sitemap не объявлен."),
        why: "Заблокированный краулер не лечится никаким контентом — это единственная поломка, из-за которой всё остальное бессмысленно. Краулеры без своих правил не заблокированы, так что само по себе это не срочно: важно, что общая группа писалась под поисковики и может закрывать пути по причинам, которые уже неактуальны.",
      };
    }
    case "js_rendered": {
      /* Rebuilt from the figures rather than translated from the English
         sentence: the backend writes one, and a second one here that has to
         stay in step with it is a sentence that eventually will not. */
      const models = (x.models as unknown as Record<string, { named: number; answers: number }> | undefined) || {};
      const keys = Object.keys(models).filter((k) => models[k].answers > 0);
      let spread = "";
      if (keys.length >= 2) {
        const rate = (k: string) => models[k].named / models[k].answers;
        const ranked = [...keys].sort((a, b) => rate(a) - rate(b));
        const worst = ranked[0], best = ranked[ranked.length - 1];
        if (rate(worst) < rate(best)) {
          spread = ` По этому прогону ${MODEL_RU(worst)} называет вас в ${models[worst].named} из ${models[worst].answers}, а ${MODEL_RU(best)} — в ${models[best].named} из ${models[best].answers}. Это та самая картина, которую даёт такой рендеринг: модели по-разному читают страницу — кто-то выполняет JavaScript, кто-то нет.`;
        }
      }
      return {
        title: "Пока не выполнится JavaScript, на странице почти нет текста",
        found: `В самом HTML только ${Number(x.body_chars) || 0} символов текста.` + spread,
        why: "Большинство краулеров, которые питают ассистентов, не выполняют JavaScript и видят пустую страницу. Пока это так, ничто другое из списка не поможет.",
      };
    }
    case "indexable": {
      const noindex = Boolean(x.noindex);
      const canonical = String(x.canonical || "");
      const where = [x.in_meta ? '<meta name="robots">' : "", x.in_header ? "заголовке X-Robots-Tag" : ""].filter(Boolean);
      const parts = [
        noindex ? `Страница просит не индексировать себя — в ${where.join(" и ")}.` : "",
        canonical ? `Её canonical указывает на ${canonical}, а не на саму себя.` : "",
      ].filter(Boolean);
      return {
        title: noindex ? "Страница просит не индексировать себя" : "Страница говорит, что настоящая — другая",
        found: parts.join(" "),
        why: noindex
          ? "Ассистенты достают ответы из индексов, построенных ровно на этих сигналах, так что страница с таким тегом участвует либо как копия, либо никак. И ломается это молча: в браузере страница выглядит безупречно."
          : "Canonical передаёт зачёт той странице, которую называет. Если так и задумано — проверять и улучшать надо именно её. Если это осталось от шаблона — эта страница работает на чужой адрес.",
      };
    }
    default:
      return { title: f.title, found: f.found, why: f.why };
  }
}

/* Where in the markup a change goes. Keyed on the field rather than on the
   backend's sentence, so wording changes there do not silently fall back to
   English here. */
const WHERE_RU: Record<string, string> = {
  title: "<head><title>",
  h1: "первый <h1> на странице",
  meta_description: '<meta name="description">',
  faq: "новый блок FAQ с разметкой FAQPage",
  "robots.txt": "/robots.txt",
  rendering: "сборка сайта",
  "robots directive": '<meta name="robots"> / заголовок X-Robots-Tag',
  canonical: '<link rel="canonical">',
};

/* The add-prompts control. Lives in a component because it is rendered on
   three screens, and three hand-copied versions is how the admin exemption and
   the audit-saving block drifted apart before. */
function AddPromptsBox({ t, open, setOpen, text, setText, busy, error, onSubmit, note, models }: {
  t: Strings; open: boolean; setOpen: (v: boolean) => void;
  text: string; setText: (v: string) => void;
  busy: boolean; error: string; onSubmit: () => void; note: React.ReactNode;
  // Named, because "waiting on the models" is a worse sentence than the
  // list of which ones are actually being waited on.
  models: string;
}) {
  if (!open) {
    return (
      <div className="mt-6">
        <button onClick={() => setOpen(true)} className="text-xs text-neutral-400 hover:text-neutral-900">
          + {t.addPromptsLink}
        </button>
        {note}
      </div>
    );
  }
  return (
    <div className="mt-6 rounded-2xl border border-neutral-150 p-5">
      <p className="text-sm font-medium">{t.addPromptsLink}</p>
      <p className="mt-1 text-xs text-neutral-400">{t.addPromptsHint}</p>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t.addPromptsPlaceholder}
        rows={3}
        className="mt-3 w-full rounded-lg border border-neutral-200 px-3 py-2 text-sm outline-none focus:border-neutral-900"
      />
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
      {/* This one is genuinely slow — it is a real run against every model —
          so the wait says what is happening rather than greying out a label. */}
      {busy && <WaitingSteps steps={t.waitAddPrompts(models)} className="mt-4" />}
      <div className="mt-3 flex gap-2">
        <button onClick={onSubmit} disabled={busy || text.trim().length === 0}
          className="rounded-lg bg-neutral-900 px-4 py-2 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-50">
          {busy ? t.addPromptsRunning : t.addPromptsAction}
        </button>
        <button onClick={() => setOpen(false)} disabled={busy}
          className="rounded-lg border border-neutral-200 px-4 py-2 text-xs text-neutral-600 hover:text-neutral-900 disabled:opacity-50">
          {t.addPromptsCancel}
        </button>
      </div>
    </div>
  );
}

function statLabel(name: string, isYou: boolean, youLabel: string) {
  return isYou ? `${name} (${youLabel})` : name;
}

/* The sources the model read, under the answer it wrote.

   The backend appends these to the answer text as a "Sources:" block and used to
   strip them again on the way out, leaving only the CITED chips — which say
   whether your own domain turned up, not which pages the model was reading. For
   working out why a competitor was named and you were not, the pages are the
   whole answer, so they are shown as links. `sources` carries the URLs;
   `cited_domains` is the fallback for audits saved before it existed, and those
   stay as plain chips because a domain has no page to open. */
/* A link that names no page.

   Google hands out `google.com/goto?url=<blob>` and
   `vertexaisearch.cloud.google.com/grounding-api-redirect/...` instead of the
   page it means. The server follows them, and about half will not resolve —
   the blob is a protobuf whose bytes are encrypted behind the same header
   every time, so there is nothing to decode locally either.

   What arrived on screen was twelve rows reading "google.com/goto", each
   clickable, none of them telling the reader anything. Counting them is
   honest; printing them twelve times is not useful. They are counted and
   said once.

   Also here: thumbnails and map pins from the results block. They were never
   pages anyone can write for, and the backend drops them from new runs — this
   catches them in audits already stored. */
export function isUnnamedSource(u: string): boolean {
  return /google\.com\/goto\?|vertexaisearch\.cloud\.google\.com|googleusercontent\.com|gstatic\.com/.test(u)
    || /^https?:\/\/(www\.)?google\.com\/(maps|searchviewer|imgres|travel|shopping)/.test(u);
}

function SourceList({ info, label, unnamedNote }: { info: ModelMentionInfo; label: string; unnamedNote: string }) {
  const all = info.sources || [];
  const urls = all.filter((u) => !isUnnamedSource(u));
  const unnamed = all.length - urls.length;
  if (urls.length === 0 && unnamed > 0) {
    return (
      <p className="mt-2 text-[10px] text-neutral-400">
        {label} — {unnamed} · {unnamedNote}
      </p>
    );
  }
  if (urls.length > 0) {
    return (
      <div className="mt-2">
        <span className="text-[10px] uppercase tracking-wide text-neutral-400">{label}</span>
        <ol className="mt-1 space-y-0.5">
          {urls.map((u, i) => {
            // Host and path separately: several sources often share a domain, and
            // "capterra.com" four times over says nothing about which page was read.
            let host = u, path = "";
            try {
              const p = new URL(u);
              host = p.hostname.replace(/^www\./, "");
              path = decodeURIComponent(p.pathname).replace(/\/$/, "");
            } catch { /* unparseable: show it raw rather than hide it */ }
            return (
              <li key={`${u}-${i}`} className="flex gap-1.5 text-[10px] leading-snug">
                <span className="w-3 shrink-0 text-right text-neutral-400">{i + 1}</span>
                <a href={u} target="_blank" rel="noopener noreferrer"
                   className="min-w-0 truncate underline decoration-neutral-300 hover:decoration-neutral-500"
                   title={u}>
                  <span className="text-neutral-700">{host}</span>
                  {path && <span className="text-neutral-400">{path}</span>}
                </a>
              </li>
            );
          })}
        </ol>
        {unnamed > 0 && (
          <p className="mt-1 pl-[18px] text-[10px] text-neutral-400">
            + {unnamed} · {unnamedNote}
          </p>
        )}
      </div>
    );
  }
  const domains = info.cited_domains || [];
  if (domains.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      <span className="text-[10px] uppercase tracking-wide text-neutral-400">{label}</span>
      {domains.map((d) => (
        <span key={d} className="rounded-full border border-neutral-200 px-2 py-0.5 text-[10px] text-neutral-600">{d}</span>
      ))}
    </div>
  );
}

/* AI answers come back as markdown — headings, bold, and comparison tables.
   Rendering them raw showed literal ** and pipe characters, so we render
   properly but keep the type small to fit inside an expanded row.

   Any arithmetic in the question gets answered in LaTeX, which the markdown
   renderer does not know about: a Russian audit put
   `\frac{\text{Прибыль}}{\text{Затраты}} \times 100%` on screen as written.
   `plainMath` rewrites it as readable arithmetic rather than typesetting it.
   Nobody on this screen is checking the algebra — they are reading what the
   model said about a brand, and the formula has to stop being in the way. */
function AnswerMarkdown({ text }: { text: string }) {
  return (
    <div className="text-xs leading-relaxed text-neutral-700">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ children }) => <p className="mb-1 mt-3 text-sm font-semibold text-neutral-900">{children}</p>,
          h2: ({ children }) => <p className="mb-1 mt-3 text-sm font-semibold text-neutral-900">{children}</p>,
          h3: ({ children }) => <p className="mb-1 mt-2 text-xs font-semibold text-neutral-900">{children}</p>,
          p: ({ children }) => <p className="mb-2">{children}</p>,
          strong: ({ children }) => <strong className="font-semibold text-neutral-900">{children}</strong>,
          ul: ({ children }) => <ul className="mb-2 list-disc space-y-0.5 pl-4">{children}</ul>,
          ol: ({ children }) => <ol className="mb-2 list-decimal space-y-0.5 pl-4">{children}</ol>,
          li: ({ children }) => <li>{children}</li>,
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer" className="text-neutral-900 underline underline-offset-2">{children}</a>
          ),
          code: ({ children }) => <code className="rounded bg-neutral-100 px-1 py-0.5 text-[11px]">{children}</code>,
          table: ({ children }) => (
            <div className="mb-2 overflow-x-auto">
              <table className="w-full border-collapse text-[11px]">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="border-b border-neutral-200">{children}</thead>,
          th: ({ children }) => <th className="px-2 py-1.5 text-left align-top font-medium text-neutral-900">{children}</th>,
          td: ({ children }) => <td className="border-b border-neutral-100 px-2 py-1.5 align-top">{children}</td>,
          hr: () => <hr className="my-2 border-neutral-100" />,
        }}
      >
        {plainMath(text)}
      </ReactMarkdown>
    </div>
  );
}


const API_URL = "https://web-production-b2168.up.railway.app";


/* Which pages the models cited, and whether the brand is actually on them.

   Runs on demand rather than as part of the audit: opening 10-20 pages takes
   10-30 seconds, and nobody should wait that long before seeing their score. */

/* The excerpt is a slice out of a markdown answer, so it arrives carrying
   ## headings and ** marks. Rendering full markdown here would pull in
   headings and tables mid-sentence; stripping the syntax and keeping only
   bold reads as prose while preserving the emphasis the model intended. */
/* Cut at the end of a sentence. Never inside one.

   `slice(0, 160)` lands wherever it lands, which is how the quote card showed
   "Set Loyalty — po…" — two letters of a word, mid-clause.

   So whole sentences are taken while they fit. If even the first one does not
   fit, it is kept whole anyway and the limit gives way: half a sentence is not
   a shorter excerpt, it is a broken one.

   HARD_MAX is the one exception. A model that answers in a single 900-character
   sentence would otherwise fill the card, and at that length the text has
   stopped being a quote. There the cut falls back to a word boundary, which is
   still never mid-word.

   The ellipsis is added only when something was actually left behind. */
const HARD_MAX_FACTOR = 2.5;

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;

  // Split after terminal punctuation, keeping it with its sentence.
  const parts = text.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) || [text];

  /* No exception for the first part. Letting it in unconditionally — which
     `out && ...` did — meant `out` was never empty, the branch below never ran,
     and a single 300-character sentence was returned in full against a limit of
     100. */
  let out = "";
  for (const part of parts) {
    if ((out + part).trim().length > limit) break;
    out += part;
  }
  out = out.trim();

  // Nothing fit: keep the first sentence whole, unless it is so long that it
  // is no longer a quote.
  if (!out) {
    const first = parts[0].trim();
    if (first.length <= limit * HARD_MAX_FACTOR) return first;
    const head = first.slice(0, limit);
    const space = head.lastIndexOf(" ");
    const cut = space > limit / 2 ? head.slice(0, space) : head;
    return cut.replace(/[\s,;:\u2014-]+$/, "") + "\u2026";
  }

  return out === text.trim() ? out : out + " \u2026";
}

/* A readable name for a page we could not read.

   A McKinsey link is 120 characters of slug and tracking parameters and tells
   the reader nothing. The last path segment usually carries the headline the
   publisher wrote — "members-only-delivering-greater-value-through-loyalty-and-
   pricing" — so it is unhyphenated and given a capital. Crude, and still far
   better than the raw path.

   Returns "" when the slug is not words: an id, a date, a bare domain. A made-up
   title is worse than none, and the caller falls back to the path. */
function titleFromSlug(url: string): string {
  let last = "";
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    last = parts[parts.length - 1] || "";
  } catch { return ""; }
  last = last.replace(/\.(html?|php|aspx?)$/i, "");
  if (!/[a-z\u0430-\u044f]/i.test(last)) return "";       // ids and dates, not words
  // Publishers prefix the slug with the post id — vc.ru gives
  // "2521314-top-10-programm". The number is for their database, not the reader.
  const words = last.replace(/^\d+[-_]+/, "").replace(/[-_]+/g, " ").trim();
  if (words.length < 8 || !words.includes(" ")) return ""; // one token is not a title
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function excerptToNodes(text: string, limit = 150): React.ReactNode[] {
  const cleaned = text
    .replace(/^[-*]\s+/gm, "")        // bullet markers at line start
    .replace(/\s+/g, " ")
    // Headings are matched after collapsing newlines, so a "###" that ended up
    // mid-sentence gets removed too rather than showing as literal hashes.
    .replace(/#{1,6}\s+/g, "")
    .replace(/`+/g, "")
    .trim();
  const clipped = clip(cleaned, limit);

  const out: React.ReactNode[] = [];
  let last = 0;
  const bold = /\*\*(.+?)\*\*/g;
  let m: RegExpExecArray | null;
  while ((m = bold.exec(clipped)) !== null) {
    if (m.index > last) out.push(clipped.slice(last, m.index));
    out.push(<strong key={m.index} className="font-medium text-neutral-700">{m[1]}</strong>);
    last = m.index + m[0].length;
  }
  // Strip stray asterisks from the tail: a bold marker cut in half by the
  // character limit would otherwise render as literal "**".
  if (last < clipped.length) out.push(clipped.slice(last).replace(/\*+/g, ""));
  return out.length ? out : [clipped.replace(/\*+/g, "")];
}

/* Screen 2: the prompts competitors answer and the brand does not.

   Selecting prompts writes them to Supabase. That list is what the next audit
   compares against - it is the reason to come back rather than just re-read a
   report. */
function CompetitorPrompts({ data, t, lang, setLang, onBack, addBox }: { data: AuditData; t: Strings; lang: Lang; setLang: (l: Lang) => void; onBack: () => void; addBox?: React.ReactNode }) {
  const ran = useMemo(() => modelsIn(data), [data]);

  const rows = useMemo(() => {
    return data.results
      .map((r) => {
        const models = scoredOnly(data, ran).map((k) => infoFor(r, k));
        const youHere = models.some((m) => m.mentioned);
        const rivals = Array.from(new Set(models.flatMap((m) => m.competitors_found || [])));
        // Names the models brought up that nobody asked us to track. Often the
        // more useful finding, so they are shown but kept visually apart.
        const found = Array.from(new Set(models.flatMap((m) => m.discovered_brands || [])));
        // The sources have to come from whichever model's answer is on screen,
        // not from a merge of both — otherwise the list cites pages that the
        // answer above it was not written from.
        const shown = r.chatgpt.answer ? r.chatgpt : r.gemini.answer ? r.gemini : null;
        const answer = shown?.answer || "";
        return { prompt: r.prompt, rivals, found, answer, info: shown, youHere,
                 searchVolume: r.search_volume,
                 keywordPhrase: r.keyword_phrase,
                 keywordSource: r.keyword_source };
      })
      .filter((r) => !r.youHere && r.rivals.length > 0);
  }, [data.results]);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [tracked, setTracked] = useState<{ prompt: string; created_at: string }[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) { if (!cancelled) setTracked([]); return; }
        const { data: rows } = await supabase
          .from("tracked_prompts")
          .select("prompt, created_at")
          .eq("user_id", user.id)
          .ilike("brand", data.brand);
        if (!cancelled) setTracked((rows || []) as { prompt: string; created_at: string }[]);
      } catch {
        if (!cancelled) setTracked([]);
      }
    })();
    return () => { cancelled = true; };
  }, [data.brand]);

  /* A tracked prompt may not have been in this run at all - the audit may have
     been made before it was picked. Saying "not yet" in that case would be a
     lie, so the three states are kept apart. */
  const trackedRows = useMemo(() => {
    if (!tracked) return [];
    return tracked.map((row) => {
      const p = row.prompt;
      const added = row.created_at
        ? new Date(row.created_at).toLocaleDateString(lang === "ru" ? "ru-RU" : "en-GB",
            { day: "numeric", month: "long", year: "numeric" })
        : "";
      const hit = data.results.find((r) => r.prompt.toLowerCase() === p.toLowerCase());
      if (!hit) return { prompt: p, state: "unknown" as const, rivals: [] as string[], added };
      const models = scoredOnly(data, ran).map((k) => infoFor(hit, k));
      return {
        prompt: p,
        state: models.some((m) => m.mentioned) ? ("present" as const) : ("absent" as const),
        rivals: Array.from(new Set(models.flatMap((m) => m.competitors_found || []))),
        added,
      };
    });
  }, [tracked, data.results, lang]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failed, setFailed] = useState(false);

  const toggle = (p: string) => {
    setSaved(false);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  };

  const save = async () => {
    setSaving(true);
    setFailed(false);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error("not signed in");
      const rowsToSave = Array.from(selected).map((prompt) => ({
        user_id: user.id,
        brand: data.brand,
        prompt,
      }));
      // Re-selecting a prompt already tracked should not error.
      const { error } = await supabase
        .from("tracked_prompts")
        .upsert(rowsToSave, { onConflict: "user_id,brand,prompt" });
      if (error) throw error;
      setSaved(true);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen bg-white text-neutral-900">
      <header className="sticky top-0 z-40 border-b border-neutral-100 bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <button onClick={onBack} className="flex items-center gap-2 text-sm text-neutral-500 hover:text-neutral-900">
            <ArrowLeft className="h-4 w-4" /> {t.backToDashboard}
          </button>
          <LangSwitch lang={lang} setLang={setLang} />
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-6 py-10 pb-28">
        <h1 className="text-xl font-semibold">{t.competitorsTitle}</h1>
        <p className="mt-1 text-sm text-neutral-500">{t.competitorsSub(rows.length)}</p>

        {rows.length === 0 ? (
          <p className="mt-6 rounded-xl border border-dashed border-neutral-200 p-6 text-center text-sm text-neutral-400">
            {t.uncoveredEmpty}
          </p>
        ) : (
          <div className="mt-6 overflow-hidden rounded-2xl border border-neutral-150">
            <div className="grid grid-cols-[26px_1.4fr_0.6fr_2fr_0.9fr] gap-2 bg-neutral-50 px-4 py-2.5 text-[10px] uppercase tracking-wide text-neutral-400">
              <span />
              <span>{t.colPrompt2}</span>
              <span>{t.colVolume}</span>
              <span>{t.colAnswer}</span>
              <span>{t.colMentions}</span>
            </div>
            {rows.map((r, i) => {
              const open = openRow === r.prompt;
              return (
                <div key={i} className="border-t border-neutral-100">
                  <div className="grid grid-cols-[26px_1.4fr_0.6fr_2fr_0.9fr] items-start gap-2 px-4 py-3">
                    <input
                      type="checkbox"
                      checked={selected.has(r.prompt)}
                      onChange={() => toggle(r.prompt)}
                      className="mt-0.5"
                    />
                    <span className="pr-2 text-xs">{r.prompt}</span>
                    {/* Google search volume for this exact phrase, when there is
                        any. Absent means one of two things — the phrase is too
                        long for the API to accept, or Google has no data — and
                        neither is zero, so the dash stays rather than a number
                        that would claim nobody searches it. */}
                    {typeof r.searchVolume === "number" ? (
                      <span className="text-xs text-neutral-700" title={t.volumeTitle}>
                        {r.searchVolume.toLocaleString(lang === "ru" ? "ru-RU" : "en-US")}
                        {/* The phrase, every time there is a number. Without it
                            the column claims people type the prompt, and for a
                            derived row that is simply false. */}
                        {r.keywordPhrase && (
                          <span className="mt-0.5 block text-[10px] leading-tight text-neutral-400"
                                title={r.keywordSource === "derived" ? t.volumeDerived : t.volumeExact}>
                            {r.keywordPhrase}
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="text-xs text-neutral-300" title={t.volumeMissing}>{t.noVolume}</span>
                    )}
                    <div className="pr-2">
                      <p className="text-[11px] leading-relaxed text-neutral-500">
                        {r.answer ? excerptToNodes(r.answer) : "—"}
                      </p>
                      {r.answer && (
                        <button
                          onClick={() => setOpenRow(open ? null : r.prompt)}
                          className="mt-1 text-[11px] text-neutral-400 underline underline-offset-2 hover:text-neutral-900"
                        >
                          {open ? t.closeAnswer : t.openAnswer}
                        </button>
                      )}
                    </div>
                    <div className="text-[11px] leading-relaxed">
                      <span className="text-neutral-500">{r.rivals.join(", ") || "—"}</span>
                      {r.found.length > 0 && (
                        <p className="mt-1 text-neutral-400">
                          <span className="text-[10px] uppercase tracking-wide text-neutral-300">{t.alsoNamed}</span>
                          <br />{r.found.join(", ")}
                        </p>
                      )}
                    </div>
                  </div>

                  {open && r.answer && (
                    <div className="border-t border-neutral-100 bg-neutral-50/60 px-4 py-4">
                      <AnswerMarkdown text={r.answer} />
                      {r.info && <SourceList info={r.info} label={t.citedDomains} unnamedNote={t.unnamedSources} />}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <div className="mt-10">
          <h2 className="text-sm font-medium">{t.trackedTitle}</h2>
          {trackedRows.length === 0 ? (
            <p className="mt-2 text-xs text-neutral-400">{t.trackedEmpty}</p>
          ) : (
            <div className="mt-3 overflow-hidden rounded-2xl border border-neutral-150">
              {trackedRows.map((r, i) => (
                <div key={i} className="flex items-start justify-between gap-4 border-b border-neutral-100 px-4 py-3 last:border-0">
                  <div>
                    <p className="text-xs">{r.prompt}</p>
                    {r.rivals.length > 0 && (
                      <p className="mt-0.5 text-[11px] text-neutral-400">{r.rivals.join(", ")}</p>
                    )}
                  </div>
                  <span className={`whitespace-nowrap text-[11px] font-medium ${
                    r.state === "present" ? "text-emerald-600"
                    : r.state === "absent" ? "text-neutral-400"
                    : "text-neutral-300"
                  }`}>
                    {r.state === "present" ? t.youAppearShort
                      : r.state === "absent" ? t.youDontAppearShort
                      : t.addedOn(r.added)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {addBox}
      </main>

      {selected.size > 0 && (
        <div className="fixed bottom-0 left-0 right-0 border-t border-neutral-150 bg-white/95 backdrop-blur">
          <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-6 py-4">
            <div>
              <p className="text-sm font-medium">{t.selectedCount(selected.size)}</p>
              <p className="mt-0.5 text-xs text-neutral-400">
                {saved ? t.trackSaved : failed ? t.trackFailed : t.trackHint}
              </p>
            </div>
            <button
              onClick={save}
              disabled={saving || saved}
              className="whitespace-nowrap rounded-lg bg-neutral-900 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-neutral-700 disabled:opacity-50"
            >
              {saving ? t.trackSaving : saved ? t.trackSaved : t.trackButton}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* Which sites the models drew on, and whether the brand is on any of them.

   Domains show immediately from the audit. Opening 10-20 pages to check for the
   brand takes 10-30 seconds, so that part runs only when asked. */
/* The source check used to live inside SourceGap, which was fine while the
   overview was the only screen that wanted it. Influence wants the same
   verdicts, and running the same 10–25 page fetches a second time would be
   both slow and, for the pages behind a rate limit, differently wrong. So one
   run, held above both, shared by reference. */
type SourceChecks = {
  domains: { domain: string; urls: string[]; count: number }[];
  urlCount: number;
  checks: SourceCheck[] | null;
  loading: boolean;
  failed: boolean;
  run: () => Promise<void>;
  /* How many answers cited a page. Free — it is already in the payload — and
     it is the number that decides which source is worth the work, so it
     travels with the verdicts rather than being looked up beside them. */
  citedCount: (url: string) => number;
  /* Which questions sent a model to a page. */
  promptsFor: (url: string) => string[];
  /* Competitors' domains, so a page can be recognised as one of theirs. */
  rivalDomains: string[];
};

/* Ranking is free and reading is not. The audit now stores every cited page
   rather than one per site, which is what makes a suggestion able to name a
   place; but each check opens that page and waits for it. So all of them are
   counted and ordered, and only the most-cited are opened. Twenty is roughly
   half a minute, which is a wait someone will sit through. */
const CHECK_PAGES = 20;

function useSourceChecks(data: AuditData): SourceChecks {
  const [checks, setChecks] = useState<SourceCheck[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const domains = useMemo(() => {
    const byDomain = new Map<string, { urls: string[]; count: number }>();
    for (const c of data.citations) {
      const e = byDomain.get(c.domain) || { urls: [], count: 0 };
      e.urls.push(c.url);
      e.count += c.total || 1;
      byDomain.set(c.domain, e);
    }
    return Array.from(byDomain, ([domain, e]) => ({ domain, ...e }))
      .sort((a, b) => b.count - a.count);
  }, [data.citations]);

  /* Every cited page, most-cited first. The audit's own order already is this,
     but it is restated rather than relied on: a stored payload from before the
     per-page change, or one merged by a retry, can arrive in any order. */
  const pages = useMemo(
    () => [...data.citations]
      .map((c) => ({ url: c.url, domain: c.domain, count: c.total || 1 }))
      .sort((a, b) => b.count - a.count),
    [data.citations]);

  const counts = useMemo(
    () => new Map(pages.map((p) => [p.url, p.count])), [pages]);
  const citedCount = useCallback((url: string) => counts.get(url) ?? 0, [counts]);

  const prompts = useMemo(() => new Map(data.citations.map((c) =>
    // `prompt` is what an audit stored before the list existed; falling back to
    // it means an older report exports one question rather than none.
    [c.url, c.prompts?.length ? c.prompts : (c.prompt ? [c.prompt] : [])])),
    [data.citations]);
  const promptsFor = useCallback((url: string) => prompts.get(url) ?? [], [prompts]);

  const rivalDomains = useMemo(
    () => data.competitor_ranking.filter((c) => !c.is_your_brand)
      .map((c) => (c.domain || "").replace(/^www\./, "").toLowerCase())
      .filter(Boolean),
    [data.competitor_ranking]);

  /* What the run will actually open, not what exists. The label beside the
     button promises this number and then the progress line counts up to it. */
  const urlCount = useMemo(
    () => Math.min(pages.length, CHECK_PAGES), [pages]);

  /* Sent in small batches, all in flight at once, with the results appended as
     each lands. One request for everything took five seconds behind a greyed
     out label, which reads as a hang; this way the screen moves while the rest
     is still running.

     Parallel rather than sequential on purpose — sequential batches would show
     progress and be slower overall, which is a bad trade. Total time stays the
     slowest batch. */
  const BATCH = 3;

  const run = async () => {
    // Guarded, because two screens can now reach the same button.
    if (loading || checks) return;
    const urls = pages.slice(0, CHECK_PAGES).map((p) => p.url);
    setLoading(true);
    setFailed(false);
    setChecks([]);

    const batches: string[][] = [];
    for (let i = 0; i < urls.length; i += BATCH) batches.push(urls.slice(i, i + BATCH));

    const body = {
      brand: data.brand,
      brand_domain: data.brand_domain || "",
      competitors: data.competitor_ranking.filter((c) => !c.is_your_brand).map((c) => c.name),
    };

    const settled = await Promise.allSettled(batches.map(async (batch) => {
      const res = await apiFetch(`${API_URL}/source-gap`, {
        method: "POST",
        body: JSON.stringify({ ...body, urls: batch }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const json = await res.json();
      setChecks((prev) => [...(prev || []), ...(json.results || [])]);
      return json.results || [];
    }));

    // A batch that failed must not look like pages that came back clean. If
    // every one failed there is nothing on screen, so say so; if some worked,
    // the rows that arrived are real and the rest simply have no verdict.
    if (settled.every((r) => r.status === "rejected")) {
      setChecks(null);
      setFailed(true);
    }
    setLoading(false);
  };

  return { domains, urlCount, checks, loading, failed, run,
           citedCount, promptsFor, rivalDomains };
}

function SourceGap({ src, t }: { src: SourceChecks; t: Strings }) {
  const { domains, urlCount, checks, loading, failed, run } = src;
  const [expanded, setExpanded] = useState(false);
  /* Which domain's pages are open. A domain is a bundle: mindbox.ru 4x is
     four different pages, and which page the model read is the thing worth
     seeing. The URLs were already here, folded away. */
  const [openDomain, setOpenDomain] = useState<string | null>(null);

  /* Opening the list is this screen's business, not the shared run's: the
     recommendations screen shares the verdicts and has no chips to expand. */
  const startRun = () => { setExpanded(true); return run(); };

  const statusFor = (domain: string) => {
    const mine = (checks || []).filter((c) => c.domain === domain);
    if (!mine.length) return null;
    const hit = mine.find((c) => c.status === "present");
    if (hit) return { status: "present" as const, foundIn: hit.found_in || "", reason: "" };
    if (mine.some((c) => c.status === "absent")) return { status: "absent" as const, foundIn: "", reason: "" };
    return { status: "unreadable" as const, foundIn: "", reason: mine[0].reason };
  };

  /* Counted in sites, because the line beside them is about sites and the
     chips are one per site. Counting checks instead would say "4 mention you"
     where 4 is pages and the number next to it is domains — and now that a
     site can contribute several pages, those two drift apart. */
  const checkedDomains = useMemo(
    () => new Set((checks || []).map((c) => c.domain)).size, [checks]);
  const presentCount = useMemo(
    () => new Set((checks || []).filter((c) => c.status === "present").map((c) => c.domain)).size,
    [checks]);

  if (domains.length === 0) return null;

  /* Expanded once checked, whichever screen did the checking — the chips are
     only worth collapsing while they all still say the same nothing. */
  const visible = expanded || checks ? domains : domains.slice(0, 3);

  return (
    <div className="mb-6 rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
      <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{t.sourcesTitle}</p>
      <p className="mt-1.5 text-xs text-neutral-500">
        {/* While batches are still landing this says how far it has got.
            "Checked all 10" the moment the first three return would be a
            claim about pages nobody has opened yet. */}
        {loading && checks
          ? t.sourcesProgress(checks.length, urlCount)
          : checks
            ? t.sourcesChecked(checkedDomains, presentCount)
            : t.sourcesSummary(domains.length)}
      </p>

      <div className="mt-3 flex flex-wrap gap-2">
        {visible.map((d) => {
          const st = statusFor(d.domain);
          return (
            <button
              key={d.domain}
              onClick={() => setOpenDomain(openDomain === d.domain ? null : d.domain)}
              title={st?.reason || t.openDomain}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] hover:border-neutral-400 ${
                openDomain === d.domain ? "border-neutral-400 bg-white" : ""
              } ${
                st?.status === "present"
                  ? "border-neutral-900 text-neutral-900"
                  : "border-neutral-200 text-neutral-500"
              }`}
            >
              {d.domain}
              <b className="font-medium text-neutral-900" title={t.citedTimes(d.count)}>{d.count}×</b>
              {st?.status === "present" && (
                <span className="text-[10px] text-neutral-500">
                  {st.foundIn === "comment" ? t.inComment : t.inPost}
                </span>
              )}
              {st?.status === "unreadable" && <span className="text-[10px] text-neutral-300">?</span>}
            </button>
          );
        })}
        {!expanded && domains.length > 3 && (
          <button onClick={() => setExpanded(true)} className="rounded-full border border-neutral-200 px-2.5 py-1 text-[11px] text-neutral-500 hover:text-neutral-900">
            {t.andMore(domains.length - 3)}
          </button>
        )}
      </div>

      {/* The pages behind one domain. Same shape as the Sources list under an
          answer — host, then path in lighter type — so a link reads the same
          way wherever it appears in the product.

          `competitors_on_page` has been coming back from the check all along
          and was never shown. It is the most useful thing here: not "you are
          missing from this domain" but "here is the page, and here is who is
          on it instead". */}
      {openDomain && (
        <div className="mt-3 space-y-2.5 border-t border-neutral-150 pt-3">
          {(domains.find((d) => d.domain === openDomain)?.urls || []).map((url) => {
            const check = (checks || []).find((c) => c.url === url);
            const rivals = check?.competitors_on_page || [];
            let path = url;
            try { path = new URL(url).pathname + new URL(url).search; } catch { /* keep raw */ }
            return (
              <div key={url}>
                {/* One line per page. A McKinsey URL is 120 characters of
                    tracking parameters and wrapped to three lines, which turned
                    a list of ten pages into a wall; the full address is still
                    in the title and one click away. */}
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={url}
                  className="flex items-baseline gap-1.5 text-[11px] hover:underline"
                >
                  <span className="shrink-0 text-neutral-500">{openDomain}</span>
                  {/* The page's name, not its address. The real title when the
                      check could read the page, the slug when it could not, and
                      the path when the slug is an id rather than words. */}
                  <span className="truncate text-neutral-800">
                    {check?.title || titleFromSlug(url) || path}
                  </span>
                </a>
                {/* Why there is no verdict, or who is on the page. Kept, because
                    "we could not read this" is a different answer from "you are
                    not on it" — but set below the link and in lighter type,
                    since it is a footnote to the address, not a second heading.
                    It read as competing with the link before. */}
                {check && (
                  <p className="mt-0.5 text-[10px] leading-tight text-neutral-300">
                    {check.status === "unreadable"
                      ? (check.reason || t.pageUnreadable)
                      : rivals.length
                        ? t.rivalsOnPage(rivals.join(", "))
                        : t.noRivalsOnPage}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!checks && (
        <button onClick={startRun} disabled={loading} className="mt-4 text-xs text-neutral-500 hover:text-neutral-900 disabled:opacity-50">
          {/* The count and a rough wait. Five seconds of a greyed-out 11px label
              that only says "opening pages" reads as a hang. */}
          {loading ? t.sourcesRunningN(urlCount) : t.sourcesRun}
        </button>
      )}
      {failed && <p className="mt-3 text-xs text-neutral-400">{t.sourcesFailed}</p>}
    </div>
  );
}

/* ── Influence: the measured half of the off-page story ──

   Same verdicts as the overview's chips, read the other way round. There the
   question is "which domains do models lean on"; here it is "which of those
   pages names a competitor and not you, and what could you do about it".

   Nothing new is fetched. The run is shared, so whichever screen starts it,
   both have the answer. */
function InfluenceSources({ src, data, t }: { src: SourceChecks; data: AuditData; t: Strings }) {
  const { domains, urlCount, checks, loading, failed, run,
          citedCount, promptsFor, rivalDomains } = src;

  /* Where a mention would do the most work: pages the models actually read to
     answer these questions, with a competitor named on them and not this
     brand, heaviest-cited first.

     Everything here was measured. Whether a mention can be had on any given
     page is a different question that nothing in this audit can answer, so the
     list stops at stating the gap — the ranking is of what models lean on,
     not of what is easy to get. Tier 3 is excluded because it is this brand's
     own site, where there is no one to persuade. */
  const opportunities = useMemo(() => {
    const brandDomain = data.brand_domain || "";
    return (checks || [])
      .filter((c) => c.status === "absent"
        && c.competitors_on_page.length > 0
        && tierOf(c.domain, brandDomain) !== 3)
      .map((c) => ({ ...c, cited: citedCount(c.url) }))
      .sort((a, b) => b.cited - a.cited || b.competitors_on_page.length - a.competitors_on_page.length)
      .slice(0, 10);
  }, [checks, data.brand_domain, citedCount]);

  /* Two groups, split on the only question that changes what you do about a
     page: is anyone from your list on it.

     This replaces a grouping by tier — who decides what goes on the page.
     That is a real distinction and it is still on each row, but it was the
     wrong thing to sort by, because it put a competitor's own franchise site
     under "press and directories" and asked the reader to wonder why they
     were not on it.

     The second group is deliberately not called background. It is the pages
     where we found nobody, which includes the pages where we looked badly —
     an unreadable page, a name spelled differently. A residual group collects
     our failures as well as the genuine passers-by, and labelling it
     "context" would quietly promote one to the other. */
  const groups = useMemo(() => {
    const withSomeone: SourceCheck[] = [];
    const passedThrough: SourceCheck[] = [];
    for (const c of checks || []) {
      (c.status === "present" || c.competitors_on_page.length
        ? withSomeone : passedThrough).push(c);
    }
    const byUse = (a: SourceCheck, b: SourceCheck) =>
      citedCount(b.url) - citedCount(a.url)
      || b.competitors_on_page.length - a.competitors_on_page.length;
    return { withSomeone: withSomeone.sort(byUse), passedThrough: passedThrough.sort(byUse) };
  }, [checks, citedCount]);

  const gaps = (checks || []).filter((c) => c.status === "absent" && c.competitors_on_page.length).length;
  const present = (checks || []).filter((c) => c.status === "present").length;

  /* One row per cited page, every page — not only the twenty that were
     opened. The unopened ones still carry everything the audit itself
     measured (who cited them, for which questions, how often); what they lack
     is the page verdict, and the column says so rather than leaving a blank
     that reads like "no competitors here".

     Spreadsheet rather than screen, so the columns are the ones you sort and
     filter by, and the multi-valued ones are joined with a pipe: a comma
     inside a quoted CSV field is legal and survives the round trip, but it
     stops a human skimming the file in a text editor. */
  const downloadCsv = () => {
    const checkFor = new Map((checks || []).map((c) => [c.url, c]));
    const verdict = (c?: SourceCheck) =>
      !c ? t.csvNotChecked
        : c.status === "present" ? t.csvYes
          : c.status === "absent" ? t.csvNo
            : t.csvUnreadable;

    /* `group` repeats what brand_present and competitors_on_page already
       imply, and earns its place anyway: it is the split the screen is
       organised by, and a file that needs a formula to reproduce the screen's
       first distinction is a file nobody sorts correctly. */
    const head = ["group", "domain", "url", "title", "type", "cited_in_answers",
                  "models", "prompts", "competitors_on_page", "brand_present",
                  "country", "language"];
    const esc = (v: unknown) =>
      v === null || v === undefined ? "" : `"${String(v).replace(/"/g, '""')}"`;

    const rows = [...data.citations]
      .sort((a, b) => (b.total || 0) - (a.total || 0))
      .map((cit) => {
        const chk = checkFor.get(cit.url);
        const title = chk?.title || titleFromSlug(cit.url) || "";
        const models = MODELS
          .filter((m) => Number(cit[`${m.key}_count`] ?? 0) > 0)
          .map((m) => m.label);
        const named = chk && (chk.status === "present" || chk.competitors_on_page.length > 0);
        return [
          !chk ? t.csvNotChecked : named ? t.grpNamed : t.grpPassed,
          cit.domain,
          cit.url,
          title,
          t.fgNames[formatOf(cit.url, title, chk?.declared_kind || "", rivalDomains)],
          cit.total ?? 0,
          models.join(" | "),
          promptsFor(cit.url).join(" | "),
          (chk?.competitors_on_page || []).join(" | "),
          verdict(chk),
          data.country || "",
          data.language || "",
        ].map(esc).join(",");
      });

    /* A byte-order mark, because Excel on Windows reads a CSV as the local
       codepage without one and turns every Cyrillic title into mojibake. The
       keyword export has the same gap and the same fix is worth making there. */
    const csv = "﻿" + [head.join(","), ...rows].join("\n");
    const href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = href;
    a.download = `sources-${(data.brand || "audit").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`
      + `-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(href);
  };

  if (domains.length === 0) return null;

  /* The tier headings and their paragraphs are gone with the grouping they
     titled; the tier itself survives as one word at the end of each row, from
     t.tierShort. The long-form strings are left in the dictionary rather than
     deleted — they are the better explanation of what the tiers mean, and the
     place for them is a definition, not a heading over a list sorted by
     something else. */

  return (
    <div className="mt-5 rounded-2xl border border-neutral-150 bg-neutral-50/60 p-6">
      <h3 className="text-sm font-semibold">{t.infTitle}</h3>
      <p className="mt-1 max-w-2xl text-sm text-neutral-500">{t.infSub}</p>

      {!checks && !loading && (
        <>
          <p className="mt-3 text-xs text-neutral-400">{t.infNotChecked(urlCount, domains.length)}</p>
          <button onClick={run} className="mt-3 rounded-lg bg-neutral-900 px-4 py-2 text-xs font-medium text-white hover:bg-neutral-800">
            {t.infRun}
          </button>
        </>
      )}
      {loading && (
        <p className="mt-3 text-xs text-neutral-400">
          {checks ? t.sourcesProgress(checks.length, urlCount) : t.sourcesRunningN(urlCount)}
        </p>
      )}
      {failed && <p className="mt-3 text-xs text-neutral-400">{t.sourcesFailed}</p>}

      {/* The one line worth reading if you read nothing else here. Held back
          until the run is done: a count of gaps out of three pages checked so
          far is a different, smaller claim than the same count out of twenty. */}
      {checks && !loading && checks.length > 0 && (
        <p className="mt-4 max-w-2xl text-sm text-neutral-900">{t.infSummary(gaps, present, checks.length)}</p>
      )}

      {/* Offered once there are verdicts to put in it. The file is worth
          having before then — the citations alone are most of it — but a
          download with an empty brand_present column teaches people the
          column is empty rather than that they skipped a step. */}
      {checks && !loading && checks.length > 0 && (
        <button
          onClick={downloadCsv}
          className="mt-3 rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium
                     text-neutral-700 transition hover:border-neutral-500 hover:text-neutral-900"
        >
          {t.csvSources(data.citations.length)}
        </button>
      )}

      {/* Above the tier groups, because this is the part that tells someone
          what to do on Monday. The groups below are the full reading; this is
          the short list drawn from it. */}
      {opportunities.length > 0 && (
        <div className="mt-5 rounded-xl border border-neutral-200 bg-white p-5">
          <h4 className="text-sm font-semibold">{t.oppTitle}</h4>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-neutral-500">{t.oppSub}</p>
          <ol className="mt-4 space-y-3">
            {opportunities.map((o, i) => (
              <li key={o.url} className="flex gap-3">
                <span className="mt-0.5 w-4 shrink-0 text-right text-xs tabular-nums text-neutral-400">
                  {i + 1}
                </span>
                <div className="min-w-0">
                  <a
                    href={o.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={o.url}
                    className="flex items-baseline gap-1.5 text-xs hover:underline"
                  >
                    <span className="shrink-0 text-neutral-500">{o.domain}</span>
                    <span className="truncate text-neutral-900">
                      {o.title || titleFromSlug(o.url) || o.url}
                    </span>
                  </a>
                  <p className="mt-0.5 text-[11px] leading-snug text-neutral-500">
                    {t.oppLine(o.cited, o.competitors_on_page.join(", "))}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}

      {checks && checks.length > 0 && (
        <div className="mt-5 space-y-6">
          {([
            { key: "with", rows: groups.withSomeone, name: t.grpNamed, desc: t.grpNamedDesc },
            { key: "past", rows: groups.passedThrough, name: t.grpPassed, desc: t.grpPassedDesc },
          ] as const).filter((g) => g.rows.length > 0).map((g) => (
            <div key={g.key}>
              <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{g.name}</p>
              <p className="mt-0.5 max-w-2xl text-xs text-neutral-400">{g.desc}</p>
              <div className="mt-2.5 space-y-3">
                {g.rows.map((r) => {
                  let path = r.url;
                  try { const u = new URL(r.url); path = u.pathname + u.search; } catch { /* keep raw */ }
                  const asked = promptsFor(r.url);
                  return (
                    <div key={r.url} className="flex gap-2.5">
                      {/* Marked only where there is a gap with someone standing
                          in it. A dot on every row is a dot on no row. */}
                      <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                        r.status === "absent" && r.competitors_on_page.length ? "bg-red-500"
                          : r.status === "present" ? "bg-green-500" : "bg-neutral-200"}`} />
                      <div className="min-w-0">
                        <a
                          href={r.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={r.url}
                          className="flex items-baseline gap-1.5 text-xs hover:underline"
                        >
                          <span className="shrink-0 text-neutral-500">{r.domain}</span>
                          <span className="truncate text-neutral-900">
                            {r.title || titleFromSlug(r.url) || path}
                          </span>
                          {/* How often the models went here. Without it a page
                              they lean on constantly and one they touched once
                              read identically, and the whole list sorts by a
                              number nobody can see. */}
                          {citedCount(r.url) > 0 && (
                            <span className="shrink-0 tabular-nums text-neutral-400">
                              {t.citedShort(citedCount(r.url))}
                            </span>
                          )}
                          {/* Who decides what goes on the page. Demoted from
                              the heading it used to be to a word at the end of
                              a line: still worth knowing before you plan an
                              approach, no longer the first thing sorted by. */}
                          <span className="shrink-0 text-neutral-300">
                            {t.tierShort[tierOf(r.domain, data.brand_domain || "")]}
                          </span>
                        </a>
                        <p className="mt-0.5 text-[11px] leading-snug text-neutral-500">
                          {r.status === "unreadable"
                            ? (r.reason || t.pageUnreadable)
                            : r.status === "present"
                              ? (r.competitors_on_page.length
                                ? t.youAndRivals(r.competitors_on_page.join(", "))
                                : t.infYouHere)
                              : r.competitors_on_page.length
                                ? t.rivalsOnPage(r.competitors_on_page.join(", "))
                                : t.noRivalsOnPage}
                        </p>
                        {/* Which questions sent a model here. The page matters
                            because of them — a source cited for the one prompt
                            you do not care about is not the same find as one
                            cited for four that you do. */}
                        {asked.length > 0 && (
                          <p className="mt-0.5 text-[11px] leading-snug text-neutral-400">
                            {t.askedFor(asked.length)} {asked.slice(0, 3).join(" · ")}
                            {asked.length > 3 ? ` · +${asked.length - 3}` : ""}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── Format gap: the shapes of page a model reads for this question ──

   Build asks what does not exist yet. This answers it from the citations
   rather than from a guess: these are the formats models actually quoted in
   this category, and these are the ones with nothing of yours in them.

   Shares the source-check run with Influence, because the verdict needed here
   — "is any page of this shape yours, or does any of them name you" — is the
   same verdict that screen already fetched. */
function FormatGap({ src, t }: { src: SourceChecks; t: Strings }) {
  const { checks, loading, rivalDomains } = src;

  const groups = useMemo(() => {
    if (!checks?.length) return [];
    const by = new Map<PageFormat, { total: number; yours: number; examples: SourceCheck[] }>();
    for (const c of checks) {
      // A page nobody could read has no title to classify and no verdict to
      // report, so it is left out rather than filed under "other".
      if (c.status === "unreadable") continue;
      const fmt = formatOf(c.url, c.title || titleFromSlug(c.url) || "",
                           c.declared_kind || "", rivalDomains);
      const g = by.get(fmt) || { total: 0, yours: 0, examples: [] };
      g.total += 1;
      if (c.status === "present") g.yours += 1;
      if (g.examples.length < 3) g.examples.push(c);
      by.set(fmt, g);
    }
    return Array.from(by, ([format, g]) => ({ format, ...g }))
      // Gaps first, then by how much of the evidence is that shape. "other" is
      // not a format anyone can act on, so it sinks regardless.
      .sort((a, b) =>
        Number(a.format === "other") - Number(b.format === "other") ||
        Number(a.yours > 0) - Number(b.yours > 0) ||
        b.total - a.total);
  }, [checks, rivalDomains]);

  // Nothing to say until the shared run has produced verdicts. The button for
  // it lives in Influence; duplicating it here would mean two ways to spend
  // the same seconds.
  if (!checks?.length) {
    return <p className="mt-4 text-xs text-neutral-400">{loading ? t.fgWaiting : t.fgNotYet}</p>;
  }

  const gaps = groups.filter((g) => g.yours === 0 && g.format !== "other");

  return (
    <div className="mt-5 rounded-2xl border border-neutral-150 bg-neutral-50/60 p-6">
      <h3 className="text-sm font-semibold">{t.fgTitle}</h3>
      <p className="mt-1 max-w-2xl text-sm text-neutral-500">{t.fgSub}</p>
      <p className="mt-4 max-w-2xl text-sm text-neutral-900">
        {gaps.length ? t.fgSummary(gaps.map((g) => t.fgNames[g.format]).join(", ")) : t.fgNoGaps}
      </p>

      <div className="mt-5 space-y-2">
        {groups.map((g) => {
          const gap = g.yours === 0 && g.format !== "other";
          /* "Everything else" is not a format anyone can go and make, so it
             gets neither verdict. A green dot there would read as "you are
             covered here", which is a claim about a bucket that means
             nothing. */
          const dot = g.format === "other" ? "bg-neutral-200" : gap ? "bg-red-500" : "bg-green-500";
          return (
            <div key={g.format} className="rounded-xl border border-neutral-100 bg-white p-4">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
                <p className="text-sm font-medium">{t.fgNames[g.format]}</p>
                <p className="text-xs text-neutral-500">{t.fgCount(g.total, g.yours)}</p>
              </div>
              {/* The pages the verdict came from. A heuristic on a title is a
                  guess, and a guess that cannot be checked is worse than one
                  that can. */}
              <div className="mt-2 space-y-1">
                {g.examples.map((c) => (
                  <a
                    key={c.url}
                    href={c.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={c.url}
                    className="flex items-baseline gap-1.5 text-[11px] hover:underline"
                  >
                    <span className="shrink-0 text-neutral-400">{c.domain}</span>
                    <span className="truncate text-neutral-600">{c.title || titleFromSlug(c.url) || c.url}</span>
                  </a>
                ))}
                {g.total > g.examples.length && (
                  <p className="text-[11px] text-neutral-300">{t.andMore(g.total - g.examples.length)}</p>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <p className="mt-3 max-w-2xl text-[11px] leading-relaxed text-neutral-400">{t.fgFootnote}</p>
    </div>
  );
}

/* ── Demand gap: branded searches nobody has answered ──

   Off-page by nature, which is why it sits in Influence: someone searching
   "<brand> отзывы" is going to land on a page about you that is not yours.

   Owner-gated and on demand, like the keyword panel, because every click is a
   paid DataForSEO lookup. */
function DemandGap({ data, t, lang }: { data: AuditData; t: Strings; lang: Lang }) {
  const [rows, setRows] = useState<KeywordRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  /* The phrases somebody already knows your name to type. The rival is the
     best-placed competitor, because "<you> vs <them>" is the comparison a
     buyer at the end of the funnel actually searches for. */
  const phrases = useMemo(() => {
    const brand = (data.brand || "").trim();
    if (!brand) return [];
    const rival = data.competitor_ranking.find((c) => !c.is_your_brand)?.name || "";
    const mods = lang === "ru"
      ? ["отзывы", "цена", "стоимость", "альтернативы", "интеграция", "внедрение"]
      : ["reviews", "pricing", "alternatives", "integration", "demo", "case study"];
    const out = mods.map((m) => `${brand} ${m}`);
    if (rival) out.push(lang === "ru" ? `${brand} или ${rival}` : `${brand} vs ${rival}`);
    return out;
  }, [data.brand, data.competitor_ranking, lang]);

  const run = async () => {
    if (!phrases.length) return;
    setBusy(true); setError(""); setRows(null);
    try {
      const res = await apiFetch(`${API_URL}/keyword-research`, {
        method: "POST",
        body: JSON.stringify({ keywords: phrases, country: (data.country || "US").toUpperCase() }),
      });
      const out = await res.json();
      if (!res.ok || (out?.error && !Array.isArray(out?.results))) {
        setError(out?.detail || out?.error || t.kwFailed);
      } else {
        setRows(out.results || []);
        if (out.error) setError(out.error);
      }
    } catch {
      setError(t.kwFailed);
    } finally {
      setBusy(false);
    }
  };

  if (!phrases.length) return null;

  const withVolume = (rows || []).filter((r) => typeof r.search_volume === "number" && r.search_volume > 0);
  // Every row blank is a statement about the data source, not about demand.
  // Saying "no demand" here would be inventing a measurement from its absence.
  const allBlank = Boolean(rows?.length) && withVolume.length === 0;

  return (
    <div className="mt-5 rounded-2xl border border-neutral-150 bg-neutral-50/60 p-6">
      <h3 className="text-sm font-semibold">{t.dgTitle}</h3>
      <p className="mt-1 max-w-2xl text-sm text-neutral-500">{t.dgSub}</p>

      {!rows && !busy && (
        <>
          <p className="mt-3 text-xs text-neutral-400">{t.dgNotRun(phrases.length, (data.country || "US").toUpperCase())}</p>
          <button onClick={run} className="mt-3 rounded-lg bg-neutral-900 px-4 py-2 text-xs font-medium text-white hover:bg-neutral-800">
            {t.dgRun}
          </button>
        </>
      )}
      {busy && <p className="mt-3 text-xs text-neutral-400">{t.kwRunning}</p>}
      {error && <p className="mt-3 text-xs text-red-600">{error}</p>}

      {allBlank && (
        <p className="mt-4 max-w-2xl rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-relaxed text-amber-900">
          {t.dgNoData((data.country || "US").toUpperCase())}
        </p>
      )}

      {rows && withVolume.length > 0 && (
        <>
          <p className="mt-4 max-w-2xl text-sm text-neutral-900">{t.dgSummary(withVolume.length, rows.length)}</p>
          <table className="mt-4 w-full text-sm">
            <thead>
              <tr className="border-b border-neutral-200 text-left text-xs text-neutral-400">
                <th className="pb-2 font-medium">{t.kwColKeyword}</th>
                <th className="pb-2 pl-4 text-right font-medium" title={t.volumeTitle}>{t.colVolume}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i} className="border-b border-neutral-100 last:border-0">
                  <td className="py-2 pr-3 text-xs">{r.keyword}</td>
                  <td className="py-2 pl-4 text-right text-xs tabular-nums">
                    {typeof r.search_volume === "number"
                      ? r.search_volume.toLocaleString(lang === "ru" ? "ru-RU" : "en-US")
                      : <span className="text-neutral-300">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

/* ── Something to watch while the work happens ──

   A greyed-out label for five seconds reads as a hang; she said so about the
   page check. This shows the stages the request actually goes through, one at
   a time, so the wait is legible instead of guessed at.

   The steps are real — they are the sequence the backend performs — but the
   pace is an estimate, so this never claims a percentage and never says it is
   finished. The last step holds for as long as the work takes: overrunning
   the estimate makes the final line sit there a while, which is honest, where
   a progress bar stuck at 90% is not.

   Deliberately has no "real progress" mode. The one request that reports a
   genuine count — the source check, which knows how many pages are done —
   already prints that count, and a measurement should not be dressed up as
   an estimate. If something else later has real numbers, it gets its own
   component rather than a branch here that nothing exercises. */
function WaitingSteps({ steps, className = "" }: { steps: string[]; className?: string }) {
  const [at, setAt] = useState(0);

  useEffect(() => {
    setAt(0);
    /* Roughly the shape of a page check: the first stages land quickly, the
       one that opens other people's pages does not. Cumulative, so a step
       cannot be skipped by a slow render. */
    const gaps = [1100, 1400, 2600, 3200];
    let elapsed = 0;
    const timers = steps.slice(1).map((_, i) => {
      elapsed += gaps[Math.min(i, gaps.length - 1)];
      return setTimeout(() => setAt(i + 1), elapsed);
    });
    return () => timers.forEach(clearTimeout);
  }, [steps]);

  const current = Math.min(at, steps.length - 1);

  return (
    <div className={`space-y-1.5 ${className}`} aria-live="polite">
      {steps.map((label, i) => {
        const state = i < current ? "done" : i === current ? "now" : "next";
        return (
          <div key={label} className="flex items-center gap-2.5">
            <span className="flex h-3 w-3 shrink-0 items-center justify-center">
              {state === "done" && (
                <svg viewBox="0 0 12 12" className="h-3 w-3 text-neutral-400" aria-hidden="true">
                  <path d="M2.5 6.2 4.8 8.5 9.5 3.8" fill="none" stroke="currentColor"
                        strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
              {/* Two rings: one steady so the row never looks empty, one
                  expanding outward. motion-reduce stops the movement and
                  leaves the steady dot, which still marks the place. */}
              {state === "now" && (
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-neutral-900 opacity-60 motion-reduce:hidden" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-neutral-900" />
                </span>
              )}
              {state === "next" && <span className="h-1.5 w-1.5 rounded-full bg-neutral-200" />}
            </span>
            <span className={`text-xs transition-colors duration-500 ${
              state === "now" ? "text-neutral-900" : state === "done" ? "text-neutral-400" : "text-neutral-300"
            }`}>
              {label}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/* Expandable row showing what each model actually answered for one prompt.
   This is the "why don't I appear / what did competitors get" view. */
function PromptRow({ result, t, tab, ran, modelsUsed, runDate }: { result: AuditResult; t: Strings; tab: ModelKey; ran: ModelName[]; modelsUsed?: Record<string, string>; runDate: string }) {
  const [open, setOpen] = useState(false);
  const models = MODELS
    .filter((m) => ran.includes(m.key))
    .filter((m) => tab === "all" || tab === m.key)
    .map((m) => ({ key: m.key, label: m.label, info: infoFor(result, m.key) }));

  const youMentioned = models.some((m) => m.info.mentioned);
  const namedBy = models.filter((m) => m.info.mentioned).map((m) => m.label);
  const competitors = Array.from(new Set(models.flatMap((m) => m.info.competitors_found)));

  return (
    <div className="bg-neutral-50/50">
      <button onClick={() => setOpen(!open)} className="flex w-full items-center justify-between gap-4 p-4 text-left transition-colors hover:bg-neutral-100/60">
        <div className="min-w-0">
          <p className="flex items-baseline gap-2 text-sm">
            {/* The direction this prompt was written for. Deliberately tiny and
                grey: it is a label on the question, not a second heading, and
                thirteen of them down a list is a lot of ink for one word.
                Shown only where the backend actually assigned one — an
                invented "Other" would be a category nobody chose. */}
            {result.prompt_type && t.promptTypes[result.prompt_type] && (
              <span className="shrink-0 rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-neutral-500">
                {t.promptTypes[result.prompt_type]}
              </span>
            )}
            <span className="min-w-0">{result.prompt}</span>
          </p>
          {/* Copilot was typed a search phrase, not this sentence. Shown on
              its tab only, because on the others it would be a detail about a
              model the reader is not looking at — and omitted everywhere would
              leave an answer sitting under a question nobody asked it. */}
          {/* What the engine actually went looking for.

              Worth more than most of what this audit measures: it is the list
              of questions a page has to answer in order to be found, rather
              than the question the customer happened to type. Only Yandex
              reports it, so it only appears there. */}
          {tab === "yandex" && (result.sub_queries?.length ?? 0) > 0 && (
            <p className="mt-1 text-xs text-neutral-400">
              {t.subQueries}{" "}
              <span className="text-neutral-500">{result.sub_queries!.join(" · ")}</span>
            </p>
          )}
          {tab === "copilot" && result.search_query && (
            <p className="mt-1 truncate text-xs text-neutral-400">
              {t.askedAs(result.search_query)}
            </p>
          )}
          {competitors.length > 0 && (
            <p className="mt-1 truncate text-xs text-neutral-400">
              {competitors.map((c, i) => `${i + 1}. ${c}`).join("  ")}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {/* Which models named you, not just that one did.

              This badge is about the prompt; the answers underneath are about
              one model each. On a prompt where Gemini named the brand and
              ChatGPT did not, the card opened on ChatGPT's answer under a
              green "You appear" — and reads as the badge being wrong. It was
              right about the prompt and silent about which answer, which is
              the half the eye was asking for. Naming them costs four words. */}
          <span className={`whitespace-nowrap rounded-full px-3 py-1 text-xs font-medium ${youMentioned ? "bg-emerald-50 text-emerald-600" : "bg-red-50 text-red-600"}`}>
            {youMentioned
              ? (namedBy.length && namedBy.length < models.length
                  ? `${t.youAppear} · ${namedBy.join(", ")}`
                  : t.youAppear)
              : t.youDontAppear}
          </span>
          {open ? <ChevronDown className="h-4 w-4 text-neutral-400" /> : <ChevronRight className="h-4 w-4 text-neutral-400" />}
        </div>
      </button>

      {open && (
        <div className="space-y-4 border-t border-neutral-100 bg-white px-4 py-4">
          {models.map((m) => (
            <div key={m.key}>
              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-600">{m.label}</span>
                <span className="text-[10px] text-neutral-400">{t.runProvenance(modelsUsed?.[m.key] ?? m.label, runDate)}</span>
                {m.info.mentioned && <span className="text-[10px] text-emerald-600">✓ {m.info.mentioned_with_link ? t.withLink : t.withoutLink}</span>}
              </div>
              {m.info.answer ? (
                <AnswerMarkdown text={m.info.answer} />
              ) : (
                <p className="text-xs italic text-neutral-400">{t.noAnswerCaptured}</p>
              )}
              <SourceList info={m.info} label={t.citedDomains} unnamedNote={t.unnamedSources} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ────────────────────────────────────────────────────────────────
   Dashboard
   ──────────────────────────────────────────────────────────────── */

/* Two labels rather than a dropdown: with two options a dropdown costs an extra
   click and hides the alternative. */
function LangSwitch({ lang, setLang }: { lang: Lang; setLang: (l: Lang) => void }) {
  return (
    <div className="flex items-center gap-0.5 rounded-lg border border-neutral-200 p-0.5">
      {(["en", "ru"] as Lang[]).map((l) => (
        <button
          key={l}
          onClick={() => setLang(l)}
          className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
            lang === l ? "bg-neutral-900 text-white" : "text-neutral-400 hover:text-neutral-900"
          }`}
        >
          {l.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

export function Dashboard({ data: raw, onBack, onProjects, lang: initialLang = "en", brandName = "Nominor", auditId = null }: { data: AuditData; onBack: () => void; onProjects?: () => void; lang?: Lang; brandName?: string; auditId?: string | number | null }) {
  /* The page URL sets the starting language, but the reader can change it.
     The audit itself can be in a different language from the interface - a
     Russian-market audit is often read by an English-speaking colleague. */
  const [lang, setLang] = useState<Lang>(initialLang);
  /* Whether the side nav is showing. Remembered, because someone who closed it
     to read the page in peace wants it closed on the next audit too — and
     because the alternative is them closing it every single time.

     Wrapped: storage throws in a private window and on a blocked-cookies
     browser, and a nav preference is not worth a blank page. */
  const [navOpen, setNavOpen] = useState<boolean>(() => {
    try { return localStorage.getItem("nm.nav") !== "closed"; } catch { return true; }
  });
  const toggleNav = () => {
    setNavOpen((was) => {
      try { localStorage.setItem("nm.nav", was ? "closed" : "open"); } catch { /* fine */ }
      return !was;
    });
  };
  const t = STR[lang];

  /* A partial payload should degrade, not blank the page. Missing arrays are
     normalised here so every use site can assume they exist. */
  /* Prompts added after the run. Holding the extended audit here rather than
     lifting it up means every figure on this screen recomputes from it without
     a single display having to know that extending exists. */
  const [extendedData, setExtendedData] = useState<AuditData | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addText, setAddText] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState("");
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");

  const data = useMemo(() => {
    const base = extendedData ?? raw;
    return ({
    ...base,
    results: Array.isArray(base?.results) ? base.results : [],
    citations: Array.isArray(base?.citations) ? base.citations : [],
    competitor_ranking: Array.isArray(base?.competitor_ranking) ? base.competitor_ranking : [],
  });
  }, [raw, extendedData]);
  const [view, setView] = useState<View>("overview");
  const [tab, setTab] = useState<ModelKey>("all");
  const [showAllCitations, setShowAllCitations] = useState(false);

  /* Held here rather than inside either screen, because both want the same
     verdicts and the pages behind them cost real seconds to open. Start it on
     the overview and Influence already has the answer, and the other way
     round. */
  const sourceChecks = useSourceChecks(data);

  /* ---- keyword research (POST /keyword-research) ----

     Separate from an audit on purpose: this answers "is this phrase worth
     going after", which is the question that comes before "does a model name
     us for it". Two DataForSEO endpoints behind it, about ten cents a lookup. */
  const [kwText, setKwText] = useState("");
  /* Which market the numbers are for. Defaults to the audit's country but is
     not tied to it: keyword research is planning work, often for a different
     client in a different market than whatever audit happens to be open. */
  const [kwMarket, setKwMarket] = useState((data.country || "US").toUpperCase());
  const [markets, setMarkets] = useState<{ code: string; name: string }[]>([]);
  const [kwRows, setKwRows] = useState<KeywordRow[]>([]);
  const [kwLoading, setKwLoading] = useState(false);
  const [kwError, setKwError] = useState("");
  /* Whether to offer the panel at all. The lookup is owner-only on the server
     now, so for a customer the button could only ever return 403 — and a
     feature that is visible and refuses is worse than one that is absent. */
  const [canKeywords, setCanKeywords] = useState(false);
  useEffect(() => {
    supabase.auth.getSession()
      .then(({ data }) => setCanKeywords(isAdmin(data.session?.user?.email)))
      .catch(() => setCanKeywords(false));
  }, []);

  useEffect(() => {
    // Served by the API so there is one list. Every model list that got
    // duplicated into this file drifted from the backend eventually.
    let alive = true;
    apiFetch(`${API_URL}/markets`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive && Array.isArray(d?.markets)) setMarkets(d.markets); })
      .catch(() => { /* the select falls back to the audit's own market */ });
    return () => { alive = false; };
  }, []);

  const runKeywords = async () => {
    const keywords = Array.from(new Set(
      kwText.split("\n").map((l) => l.trim()).filter(Boolean)));
    if (!keywords.length) return;
    setKwLoading(true); setKwError(""); setKwRows([]);
    try {
      const res = await apiFetch(`${API_URL}/keyword-research`, {
        method: "POST",
        body: JSON.stringify({ keywords, country: kwMarket }),
      });
      const out = await res.json();
      if (!res.ok || out?.error && !Array.isArray(out?.results)) {
        setKwError(out?.detail || out?.error || t.kwFailed);
      } else {
        setKwRows(out.results || []);
        // The lookup can succeed for some rows and still carry a vendor-level
        // problem; showing both beats hiding one.
        if (out.error) setKwError(out.error);
      }
    } catch {
      setKwError(t.kwFailed);
    } finally {
      setKwLoading(false);
    }
  };

  /* ---- page check (POST /page-check) ----
     Runs only when asked. Keeping it off the overview is deliberate: the
     visibility page answers "are we named", this answers "why not", and
     mixing them would make the first page slower for no reason. */
  const [pageUrl, setPageUrl] = useState(data.brand_domain ? `https://${data.brand_domain}` : "");
  const [pageCheck, setPageCheck] = useState<PageCheckResult | null>(null);
  const [pageChecking, setPageChecking] = useState(false);
  const [pageCheckError, setPageCheckError] = useState("");

  /* Prompts where neither model named the brand. These are what the proposed
     FAQ is built from, which is what later ties a movement in the score to a
     specific change rather than to "we improved the content". */
  const missedPrompts = useMemo(() => data.results
    .filter((r) => !r.gemini?.mentioned && !r.chatgpt?.mentioned)
    .map((r) => ({ text: r.prompt, type: r.prompt_type || "" })), [data.results]);

  const runPageCheck = async () => {
    const url = pageUrl.trim();
    if (!url) return;
    setPageChecking(true);
    setPageCheckError("");
    try {
      const res = await apiFetch(`${API_URL}/page-check`, {
        method: "POST",
        body: JSON.stringify({
          website: url,
          brand: data.brand,
          category: data.category || "",
          competitors: data.competitor_ranking
            .filter((c) => !c.is_your_brand && c.domain)
            .slice(0, 5)
            .map((c) => ({ name: c.name, website: `https://${c.domain}` })),
          missed_prompts: missedPrompts,
          model_results: modelResults,
        }),
      });
      const json: PageCheckResult = await res.json();
      if (json.error) {
        setPageCheckError(json.detail || json.error);
        setPageCheck(null);
      } else {
        setPageCheck(json);
      }
    } catch {
      setPageCheckError(t.pageCheckFailed);
      setPageCheck(null);
    } finally {
      setPageChecking(false);
    }
  };
  const citationsRef = useRef<HTMLDivElement>(null);
  const history = useVisibilityHistory(data.brand);

  const ran = useMemo(() => modelsIn(data), [data]);

  /* The Bing figure, shown only when there is something to say.

     Hidden when Copilot was never selected, and hidden when it was asked and
     Bing drew nothing at all — a strip reading "0%, named in 0 of 0" states a
     failure to measure as a result, which is the one thing this card must not
     do. The banner above already reports that case in words. */
  const bingSearch = useMemo(() => {
    const s = data.separate_scores?.copilot;
    if (!s || !s.answers) return null;
    return s;
  }, [data]);

  /* Asked on this run and silent throughout — distinct from never asked.
     Reads model_status rather than guessing from the results, because that is
     where the backend records what it selected as opposed to what replied. */
  const silent = useMemo<ModelName[]>(() => {
    const st = data.model_status || {};
    return MODELS.map((m) => m.key).filter(
      (k) => st[k]?.selected && !(st[k]?.answered) && !ran.includes(k));
  }, [data, ran]);

  /* Per-model counts, sent with the page check so a fact about the markup can
     be put next to the answers it explains — "GPTBot is blocked, and ChatGPT
     names you in 2 of 8 while Gemini names you in 5". Neither half is worth
     much alone, and nothing that only reads pages or only asks models can put
     them together.

     Registry-driven. The denominator is the prompts this model actually
     answered, not the prompts asked: a model that went quiet on half the run
     must not be scored as absent from it. */
  const modelResults = useMemo(() => {
    const out: Record<string, { named: number; answers: number }> = {};
    for (const key of ran) {
      const answers = data.results.filter((r) => r[key] !== undefined).length;
      if (answers > 0) out[key] = { named: modelNamedCount(data, key), answers };
    }
    return out;
  }, [data, ran]);
  useEffect(() => {
    // Opening a saved run while a model tab is selected that this run did not
    // use would show its zeros as a real measurement.
    if (tab !== "all" && !ran.includes(tab as ModelName)) setTab("all");
  }, [ran, tab]);
  const modelsForTab = (r: AuditResult) =>
    (tab === "all" ? scoredOnly(data, ran) : ran.filter((k) => k === tab)).map((k) => infoFor(r, k));

  /* The competitor table, counted for whichever tab is open.

     `competitor_ranking` arrives totalled across every model, and the card
     above it switched its denominator with the tab while these numbers did
     not. On a single-model tab that produced "Sandbox VR — 12 of 10": twelve
     mentions across four models, over the ten answers one model gave. An
     impossible number, which is the useful kind of bug — it cannot be read as
     a surprising result.

     The rows carry per-model detail already, so the counts are rebuilt from
     them rather than from the two legacy per-model fields on the stat, which
     only ever named gemini and chatgpt. The combined tab keeps using the
     backend's own totals: the headline should not drift from what was stored
     because the browser re-added it slightly differently. */
  const rankingForTab = useMemo(() => {
    if (tab === "all") return data.competitor_ranking;
    const key = tab as ModelName;
    const answered = answeredFor(data, key);
    /* Counted among the answers this model gave, not among every row. A row
       the model never answered carries no mentions, so in practice the two
       agree — but "9 of 7" was on this screen once, and a numerator that
       cannot reach outside its own denominator is the only way to be sure it
       never returns. */
    const count = (pick: (i: ModelMentionInfo) => boolean) =>
      data.results.filter((r) => {
        const i = infoFor(r, key);
        return (i.answer || "").trim() && pick(i);
      }).length;

    return data.competitor_ranking
      .map((c) => {
        /* Your own row goes through modelNamedCount rather than counting the
           rows again. That function prefers the stored per-model score and
           only falls back to the rows, and the card above this bar uses it —
           so recounting here would let the two disagree whenever a stored
           score and the rows it came from have drifted apart. */
        const total = c.is_your_brand
          ? modelNamedCount(data, key)
          : count((i) => (i.competitors_found || []).includes(c.name));
        return {
          ...c,
          total_mentions: total,
          mentions_with_link: c.is_your_brand
            ? count((i) => i.mentioned_with_link)
            : count((i) => (i.competitors_with_link || []).includes(c.name)),
          mentions_without_link: c.is_your_brand
            ? count((i) => i.mentioned_without_link)
            : count((i) => (i.competitors_without_link || []).includes(c.name)),
          mention_rate: answered ? Math.round((total / answered) * 100) : 0,
        };
      })
      .sort((a, b) => b.total_mentions - a.total_mentions);
  }, [data.competitor_ranking, data.results, tab]);

  /* ---- metrics for the selected model tab ---- */
  const metrics = useMemo(() => {
    let citationCount = 0;
    let bareMentionCount = 0;
    let scorePct = data.visibility_score;

    /* The denominator is answers, not prompts: on the combined tab every prompt
       was put to each model that ran, so eight prompts across two models are
       sixteen answers. Quoting a count against "8 prompts" would halve the rate
       the moment a second model is switched on.

       `models_run` is the same list the backend divided by, so the fraction on
       screen cannot contradict the percentage next to it. Recomputing "which
       models count" here would be a second definition of the denominator, and
       the two would disagree the first time a model ran but failed on every
       prompt. activeModels is the fallback for runs saved before models_run. */
    /* The backend sends the denominator it divided by. Recomputing it as
       prompts × models silently disagrees whenever a model was asked and did
       not answer — exactly the run where the numbers most need explaining. */
    /* The models the headline is actually over. Copilot is asked the search
       phrase rather than the prompt, so the backend leaves it out of
       `data.answers` and `data.visibility_score` — and a numerator summed over
       every model that ran would then count mentions the denominator never
       heard about. That is "9 of 7" again, one layer up.

       Older payloads carry no `separate_scores`, and every model stays in,
       which is what they were scored as. */
    const scored = scoredOnly(data, ran);
    const modelCount = Math.max(scored.length || activeModels(data).length || 1, 1);
    const allAnswers = typeof data.answers === "number" && data.answers > 0
      ? data.answers
      : data.total_prompts * modelCount;
    const answers = tab === "all"
      ? allAnswers
      : answeredFor(data, tab as ModelName) || data.total_prompts;

    /* Per-model counts come from the results, which carry every model. The
       combined tab uses the backend's own totals so the headline cannot drift
       from what was stored. Both branches used to name gemini and chatgpt, so
       selecting a third model showed the combined figures under its tab. */
    let named: number;
    if (tab === "all") {
      citationCount = data.mentions_score;
      bareMentionCount = data.citations_score;
      scorePct = data.visibility_score;
      named = scored.reduce((s, k) => s + modelNamedCount(data, k), 0);
    } else {
      const key = tab as ModelName;
      citationCount = data.results.filter((r) => infoFor(r, key).mentioned_with_link).length;
      bareMentionCount = data.results.filter((r) => infoFor(r, key).mentioned_without_link).length;
      named = modelNamedCount(data, key);
      /* Over `answers`, the same denominator the fraction beside it prints.
         Dividing by total_prompts here is what made the card say 10% above
         "named in 1 of 7". */
      scorePct = answers ? Math.round((named / answers) * 100) : 0;
    }

    const others = rankingForTab.filter((c) => !c.is_your_brand);
    const competitorAvg = others.length ? Math.round(others.reduce((s, c) => s + c.mention_rate, 0) / others.length) : 0;
    const topRivalsByCitations = [...others].sort((a, b) => b.mentions_with_link - a.mentions_with_link).slice(0, 2);
    const topRivalsByBareMentions = [...others].sort((a, b) => b.mentions_without_link - a.mentions_without_link).slice(0, 2);

    const pct = (n: number) => (answers > 0 ? Math.round((n / answers) * 100) : 0);

    return { citationCount, bareMentionCount, scorePct, competitorAvg,
             topRivalsByCitations, topRivalsByBareMentions,
             answers, named, withLinkPct: pct(citationCount), noLinkPct: pct(bareMentionCount) };
  }, [tab, data, rankingForTab]);

  /* ---- uncovered / best-covered prompts ---- */
  /* Somebody was named and it was not you.

     "Somebody" includes the brands the models raised unprompted, not only the
     rivals on your list. Counting the list alone put a prompt won by a brand
     you had not thought to track into "nobody has won" — a label that says
     the opposite of what happened, about exactly the prompt most worth
     reading, since an unfamiliar name taking your question is news twice
     over. Share of voice has named seventeen brands in a run where the list
     held four, so this is the common case rather than the edge. */
  const uncoveredPrompts = useMemo(() => {
    return data.results
      .map((r) => {
        const ms = modelsForTab(r);
        const youMentioned = ms.some((m) => m.mentioned);
        const competitors = Array.from(new Set(ms.flatMap((m) => m.competitors_found)));
        const discovered = Array.from(new Set(ms.flatMap((m) => m.discovered_brands || [])));
        return { prompt: r.prompt, competitors, discovered, youMentioned, result: r };
      })
      .filter((r) => !r.youMentioned && (r.competitors.length > 0 || r.discovered.length > 0));
  }, [tab, data.results]);

  /* Nobody at all — not you, not a rival you listed, not a brand the models
     brought up themselves. These used to appear nowhere: "covered" needs you
     named and "uncovered" needs a rival named, and a prompt that named nobody
     satisfies neither, while being the cheapest to win since there is no
     incumbent to displace. */
  const openPrompts = useMemo(() => {
    return data.results
      .map((r) => {
        const ms = modelsForTab(r);
        return {
          prompt: r.prompt,
          youMentioned: ms.some((m) => m.mentioned),
          competitors: Array.from(new Set(ms.flatMap((m) => m.competitors_found))),
          discovered: Array.from(new Set(ms.flatMap((m) => m.discovered_brands || []))),
          result: r,
        };
      })
      .filter((r) => !r.youMentioned && r.competitors.length === 0 && r.discovered.length === 0);
  }, [tab, data.results]);

  /* Every prompt in the run, in one place.

     The three buckets are a reading of the run, not the run. Each page shows
     one of them, the link to "nobody has won" disappears when that bucket is
     empty, and nothing anywhere lists all ten together — so someone who loaded
     ten prompts and counts four on a page concludes six were lost. That has
     now happened twice to the person who knows this tool best, which makes it
     the screen's fault and not the reader's.

     Ordered the way the question is usually asked: where you are missing
     first, then where you are named. The state is a word on the row, so the
     categories survive without being walls. */
  const allPrompts = useMemo(() => {
    const rank = { lost: 0, open: 1, covered: 2 };
    return data.results
      .map((r) => {
        const ms = modelsForTab(r);
        const youMentioned = ms.some((m) => m.mentioned);
        const competitors = Array.from(new Set(ms.flatMap((m) => m.competitors_found)));
        const discovered = Array.from(new Set(ms.flatMap((m) => m.discovered_brands || [])));
        const state: "covered" | "lost" | "open" = youMentioned ? "covered"
          : (competitors.length || discovered.length) ? "lost" : "open";
        return { prompt: r.prompt, state, competitors, discovered, result: r };
      })
      .sort((a, b) => rank[a.state] - rank[b.state]);
  }, [tab, data.results]);

  const bestCoveredPrompts = useMemo(() => {
    return data.results
      .map((r) => {
        const ms = modelsForTab(r);
        const youMentioned = ms.some((m) => m.mentioned);
        const competitors = Array.from(new Set(ms.flatMap((m) => m.competitors_found)));
        return { prompt: r.prompt, youMentioned, competitorCount: competitors.length, result: r };
      })
      .filter((r) => r.youMentioned)
      .sort((a, b) => a.competitorCount - b.competitorCount);
  }, [tab, data.results]);

  /* The whole run as one table: every prompt against every model.

     The sources export answers "which pages do the models read". This answers
     "what happened to each question", which is the thing a reader in a meeting
     points at. It was not downloadable at all — the screen groups prompts into
     three buckets and shows them one expandable card at a time, which is right
     for reading and useless for a handout.

     One row per prompt and model, not per prompt: a prompt is not covered or
     uncovered in general, it is covered by ChatGPT and missed by Gemini, and
     flattening that into one row per prompt is what the dashboard already
     does well enough. The file is for the detail underneath. */
  const downloadPromptsCsv = () => {
    const esc = (v: unknown) =>
      v === null || v === undefined ? "" : `"${String(v).replace(/"/g, '""')}"`;
    const head = ["prompt", "prompt_type", "asked_as", "model", "status",
                  "you_named", "named_with_link", "competitors_named",
                  "other_brands_named", "sources", "unnamed_sources",
                  "country", "language",
                  // Last on purpose. Everything before it is scannable in a
                  // spreadsheet; this one is a page of prose per cell, and
                  // putting it earlier would push the columns people actually
                  // sort by off the right-hand side.
                  "answer"];

    const labels = Object.fromEntries(MODELS.map((m) => [m.key, m.label]));
    const rows: string[] = [];
    for (const r of data.results) {
      for (const key of ran) {
        const i = infoFor(r, key);
        /* Three states, never two. "No summary drawn" is not "did not answer"
           and neither is "you were not named" — collapsing them in the export
           would undo the distinction the whole audit is built on, in the one
           artefact that leaves the building. */
        const every = i.sources || i.cited_domains || [];
        const named = every.filter((u) => !isUnnamedSource(u));
        const status = i.absent ? t.csvNoSummary
          : (i.answer || "").trim() ? t.csvAnswered : t.csvNoAnswer;
        rows.push([
          r.prompt,
          (r.prompt_type && t.promptTypes[r.prompt_type]) || r.prompt_type || "",
          // Only Copilot is asked something other than the prompt.
          key === "copilot" ? (r.search_query || "") : "",
          labels[key] ?? key,
          status,
          i.mentioned ? t.csvYes : t.csvNo,
          i.mentioned_with_link ? t.csvYes : t.csvNo,
          (i.competitors_found || []).join(" | "),
          (i.discovered_brands || []).join(" | "),
          named.join(" | "),
          // Counted, not printed. Forty-six rows of "google.com/goto?url=CAES…"
          // in one column is a file nobody reads twice, and dropping them
          // silently would understate what the model actually read.
          String(every.length - named.length),
          data.country || "",
          data.language || "",
          /* The answer itself, which the file has never carried.

             Until now the export said a model named you and which pages it
             read, and left out the sentence that did it. That sentence is
             what anyone asking "why am I not in this one" actually needs,
             and the only way to read it was expanding cards on screen one at
             a time.

             Formulas are rewritten the same way the screen rewrites them: a
             model asked anything with arithmetic answers in LaTeX, and a
             spreadsheet is no more a renderer than a table row is. No words
             change, so the file and the screen say the same thing — which
             matters more here than anywhere, because this is the artefact
             that leaves the building.

             Line endings normalised because the file separates its own rows
             with \n, and a CRLF inside a quoted cell is the kind of thing
             one parser in five gets wrong. */
          plainMath((i.answer || "").replace(/\r\n?/g, "\n")),
        ].map(esc).join(","));
      }
    }

    // The byte-order mark, for the same reason the sources export has one:
    // without it Excel on Windows reads the file as the local codepage and
    // turns every Spanish and Cyrillic prompt into mojibake.
    const csv = "﻿" + [head.join(","), ...rows].join("\n");
    const href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = href;
    a.download = `prompts-${(data.brand || "audit").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`
      + `-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(href);
  };

  /* Platform changes this run sits inside or just behind. */
  const runEvents = useMemo(
    () => eventsAround(data.run_at ? new Date(data.run_at) : new Date()),
    [data.run_at]);

  const runDate = useMemo(() => {
    const d = data.run_at ? new Date(data.run_at) : new Date();
    return d.toLocaleDateString(lang === "ru" ? "ru-RU" : "en-GB", { day: "numeric", month: "short", year: "numeric" });
  }, [data.run_at, lang]);

  /* The API returns one entry per cited URL, so a prompt that pulled three
     sources produced three identical-looking rows. Group by prompt: the prompt
     is the unit a reader thinks in, the domains are its detail. */
  const citationGroups = useMemo(() => {
    const byPrompt = new Map<string, { prompt: string; sources: Citation[] }>();
    for (const c of data.citations) {
      const key = c.prompt || "—";
      const g = byPrompt.get(key) || { prompt: key, sources: [] };
      g.sources.push(c);
      byPrompt.set(key, g);
    }
    return Array.from(byPrompt.values());
  }, [data.citations]);

  /* Volume lives on the result row, keyed by the prompt text — the same lookup
     the prompts table does. The demand column had been printing a hardcoded
     dash since before there was anything to put in it. */
  const volumeByPrompt = useMemo(() => {
    const m = new Map<string, { volume: number; phrase?: string }>();
    for (const r of data.results) {
      if (typeof r.search_volume === "number") {
        m.set(r.prompt, { volume: r.search_volume, phrase: r.keyword_phrase });
      }
    }
    return m;
  }, [data.results]);

  const visibleCitations = showAllCitations ? citationGroups : citationGroups.slice(0, 10);

  const failedModels = useMemo(() => {
    const status = data.model_status;
    if (!status) return [];
    const labels = Object.fromEntries(MODELS.map((m) => [m.key, m.label]));
    /* Four different things look alike in model_status, and only one is a
       failure worth a warning:
         enabled: false  — switched off on the server, deliberate
         selected: false — not ticked for this audit, also deliberate
         asked: 0        — never put a question, so it cannot have failed
         ok: false       — asked, and did not answer
       The second was missing once, so a model left out of the run was
       announced as having not responded, with the numbers called incomplete
       when they were exactly as complete as asked for.

       `asked: 0` is the same mistake arriving by a different road. A Russian
       audit does not run Copilot or AI Mode — no vendor sells us that market
       for those two — and both appeared in this banner beside a model that
       had genuinely crashed, which reads as three things broken when one
       was. Whatever the reason a model was not asked, not being asked is not
       failing: this condition is true for all of them and needs no theory
       about which flag should have caught it. */
    return Object.entries(status)
      .filter(([, v]) => !v.ok && v.enabled !== false && v.selected !== false
        && v.asked !== 0 && gapOf(v) > 0)
      .map(([k, v]) => ({ key: k, label: labels[k] ?? k, reason: (v.error || "").trim() }));
  }, [data.model_status]);

  /* Answered some prompts and not others — a fourth state, between the three
     above. Not a failure: the score divides by answers received, so the figure
     is sound. But the sample behind that one model is smaller than behind the
     others, and a reader comparing per-model numbers would otherwise assume
     every model was asked the same number of times. */
  const partialModels = useMemo(() => {
    const status = data.model_status;
    if (!status) return [];
    const labels = Object.fromEntries(MODELS.map((m) => [m.key, m.label]));
    return Object.entries(status)
      .filter(([, v]) => v.ok && v.selected !== false && gapOf(v) > 0)
      /* With the reason, which the backend has been sending all along.
         `model_error` builds a tally a later success cannot erase — "6 x
         rate limited (429)" — precisely so a model that answered some
         prompts and dropped others can say which and why. A model that
         answered none shows it; a model that answered most did not, and
         "DeepSeek — 6/20" left the only useful part out. The reader is
         asking why six are missing, and we knew. */
      .map(([k, v]) => {
        const reason = (v.error || "").trim();
        return `${labels[k] ?? k} — ${gapOf(v)}/${v.asked}`
          + (reason ? ` · ${reason}` : "");
      });
  }, [data.model_status]);

  /* Queries where the thing being measured does not exist.
     AI Overviews is the only entry that can report this, because it is not a
     model: it is a block on a Google results page, and Google draws it for
     some queries and not others. A local query gets a map, a navigational one
     gets the site. Nobody is cited on those — not this brand, not a rival —
     so they stay out of the denominator rather than counting as "not named".
     Which makes this a finding about the market, and it reads as one here
     rather than sharing a box with the failures. */
  const absentModels = useMemo(() => {
    const status = data.model_status;
    if (!status) return [];
    const labels = Object.fromEntries(MODELS.map((m) => [m.key, m.label]));
    return Object.entries(status)
      .filter(([, v]) => v.selected !== false && (v.absent ?? 0) > 0)
      .map(([k, v]) => `${labels[k] ?? k} — ${v.absent}/${v.asked}`);
  }, [data.model_status]);

  /* Models this audit never measured, which the server has now.

     `failedModels` can only see what is already in `model_status`, so it
     covers a model that was asked and stayed silent — and says nothing about
     a model that did not exist when the audit ran. Google AI Mode was added
     tonight, and there was no way to put it on yesterday's audit short of
     paying for the whole run again.

     The server owns the list, as it does for markets, because anything the
     browser hardcodes about which models exist goes stale the day one is
     added. Which is exactly what happened. */
  const [serverModels, setServerModels] = useState<
    { key: string; label: string; separate?: boolean }[]>([]);
  useEffect(() => {
    let alive = true;
    fetch(`${API_URL}/models`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive && Array.isArray(d?.models)) setServerModels(d.models); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const unmeasuredModels = useMemo(() => {
    const status = data.model_status || {};
    return serverModels.filter((m) => {
      const st = status[m.key];
      // Never in this audit at all, or explicitly left out of it. A model that
      // ran and failed belongs to `failedModels`, which words it differently.
      return !st || st.selected === false;
    });
  }, [serverModels, data.model_status]);

  /* ---- recommendations, categorised ---- */
  /* Measure the models that came back empty, on the prompts already asked.
     The server only buys the gaps, so a model that answered most of them costs
     the remainder and a model that answered all of them is refused outright. */
  const retryModels = async (keys?: string[]) => {
    const want = keys ?? failedModels.map((f) => f.key);
    if (want.length === 0) return;
    setRetrying(true);
    setRetryError("");
    try {
      const res = await apiFetch(`${API_URL}/audit/add-models`, {
        method: "POST",
        body: JSON.stringify({
          brand: data.brand,
          website: data.brand_domain ? `https://${data.brand_domain}` : "",
          competitor_list: data.competitor_ranking
            .filter((c) => !c.is_your_brand)
            .map((c) => ({ name: c.name, website: c.domain ? `https://${c.domain}` : "" })),
          country: data.country || "US",
          language: data.language || "",
          add_models: want,
          previous_results: withoutAnswers(data.results),
          previous_citations: data.citations,
        }),
      });
      const next = await res.json();
      if (!res.ok || next?.error || !Array.isArray(next?.results)) {
        setRetryError(next?.detail || next?.error || t.retryModelsFailed);
        return;
      }
      // The rows that come back carry the placeholder answers we sent, so they
      // cannot replace the ones on screen. Take the new models' blocks out of
      // them and graft those onto the rows already held, which is the same
      // operation the server performs on its copy — and the reason the copy
      // never needed the text in the first place.
      const addedKeys: string[] = Array.isArray(next.added_models) && next.added_models.length
        ? next.added_models : want;
      const fresh = new Map<string, Record<string, unknown>>();
      for (const row of (next.results as AuditResult[])) {
        fresh.set((row.prompt || "").trim().toLowerCase(),
                  row as unknown as Record<string, unknown>);
      }
      const results = data.results.map((row) => {
        const incoming = fresh.get((row.prompt || "").trim().toLowerCase());
        if (!incoming) return row;
        const out = { ...row } as unknown as Record<string, unknown>;
        for (const key of addedKeys) {
          if (incoming[key]) out[key] = incoming[key];
        }
        return out as unknown as AuditResult;
      });
      const merged: AuditData = { ...data, ...next, results,
                                  recommendations: data.recommendations };
      setExtendedData(merged);

      if (auditId && Array.isArray(next.added_models) && next.added_models.length) {
        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
          await saveAddedModels({ auditId, userId: user.id,
                                  models: next.added_models, data: merged });
        }
      }
    } catch {
      setRetryError(t.retryModelsFailed);
    } finally {
      setRetrying(false);
    }
  };

  const addPrompts = async () => {
    const lines = Array.from(new Set(
      addText.split("\n").map((l) => l.trim()).filter(Boolean)));
    if (lines.length === 0) return;
    setAdding(true);
    setAddError("");
    try {
      const res = await apiFetch(`${API_URL}/audit/extend`, {
        method: "POST",
        body: JSON.stringify({
          brand: data.brand,
          // Rebuilt from the ranking, which already carries each rival's domain.
          competitor_list: data.competitor_ranking
            .filter((c) => !c.is_your_brand)
            .map((c) => ({ name: c.name, website: c.domain ? `https://${c.domain}` : "" })),
          country: data.country || "US",
          language: data.language || "",
          models: data.models_run || [],
          extra_prompts: lines,
          previous_results: withoutAnswers(data.results),
          previous_citations: data.citations,
        }),
      });
      const next = await res.json();
      if (!res.ok || next?.error || !Array.isArray(next?.results)) {
        setAddError(next?.detail || next?.error || t.addPromptsFailed);
        return;
      }
      // The old rows come back carrying the placeholders we sent, so the full
      // text has to come from the copy on screen. The server's ordering is
      // kept: a row it returns that we already hold is swapped for ours, and a
      // row we do not hold is one of the prompts just added.
      const held = new Map(data.results.map(
        (r) => [(r.prompt || "").trim().toLowerCase(), r]));
      const results = (next.results as AuditResult[]).map(
        (r) => held.get((r.prompt || "").trim().toLowerCase()) ?? r);
      // Recommendations are not regenerated by an extend, so keep the ones we have.
      const merged: AuditData = { ...next, results,
                                  recommendations: data.recommendations };
      setExtendedData(merged);
      setAddText("");
      setAddOpen(false);

      if (auditId) {
        const added = (next.results as AuditResult[]).filter(
          (r) => (next.added_prompts || []).includes(r.prompt));
        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
          await saveAddedPrompts({ auditId, userId: user.id, added, data: merged });
        }
      }
    } catch {
      setAddError(t.addPromptsFailed);
    } finally {
      setAdding(false);
    }
  };

  const addNote = extendedData ? (
    <p className="mt-2 text-xs text-neutral-400">
      {t.addPromptsDone((extendedData.added_prompts || []).length, data.total_prompts)}{" "}
      {extendedData.extended_at && t.addPromptsDates(
        runDate,
        new Date(extendedData.extended_at).toLocaleDateString(
          lang === "ru" ? "ru-RU" : "en-GB", { day: "numeric", month: "short", year: "numeric" }))}
    </p>
  ) : null;

  const addBox = (
    <AddPromptsBox
      t={t} open={addOpen} setOpen={setAddOpen} text={addText} setText={setAddText}
      busy={adding} error={addError} onSubmit={addPrompts} note={addNote}
      models={ran.map((k) => MODELS.find((m) => m.key === k)?.label || k).join(", ")}
    />
  );

  const recCategories = useMemo(() => {
    const items = data.recommendations.split("\n\n").filter(Boolean);
    const buckets: Record<string, ParsedRec[]> = { mentions: [], technical: [], content: [], authority: [], keywords: [] };
    for (const raw of items) {
      /* Sorted on the raw block, not on the parsed action: the words that place
         a recommendation ("robots.txt", "reddit") turn up in the reasoning as
         often as in the instruction. */
      buckets[categorize(raw)].push(parseRec(raw, t));
    }
    return buckets;
  }, [data.recommendations, t]);

  /* ---- competitive landscape rows ----

     This was a bubble chart, and five brands with counts between zero and three
     cannot fill a plane. Scaled to the brands, a single bare mention drew the
     one brand with 0% visibility at the very top; scaled to the answers,
     everything collapsed into the bottom-left corner with the labels on top of
     each other. Both are true pictures of five small numbers in a space built
     for a hundred larger ones.

     Two bars per brand says the same thing — a citation and a bare mention are
     different outcomes — and says it at any sample size. Labels sit in their
     own column, so they cannot collide however close the values are. */
  const landscapeRows = useMemo(() => {
    // Follows the tab for the same reason the bars above it do: a share of
    // answers has to be a share of the answers being looked at.
    const all = rankingForTab;
    /* Widths are a share of answers received, the denominator both counts come
       out of, so a bar length means the same thing on every row and between two
       audits. The observed maximum is the fallback for a run stored before
       `answers` was returned. */
    const denom = metrics.answers
      || data.answers
      || Math.max(...all.map((c) => c.total_mentions), 0)
      || 1;
    return all
      .map((c) => ({
        ...c,
        citedPct: Math.min((c.mentions_with_link / denom) * 100, 100),
        barePct: Math.min((c.mentions_without_link / denom) * 100, 100),
      }))
      .sort((a, b) =>
        (b.mentions_with_link - a.mentions_with_link) ||
        (b.mentions_without_link - a.mentions_without_link));
  }, [rankingForTab, data.answers, metrics.answers]);

  /* ---- history chart geometry ---- */
  const historyGeom = useMemo(() => {
    if (!history || history.length < 2) return null;
    const w = 400, h = 90;
    const values = history.map((p) => p.visibility_score);
    const max = Math.max(...values, 100);
    const min = Math.min(...values, 0);
    const range = Math.max(max - min, 1);
    const step = w / (history.length - 1);
    const points = history.map((p, i) => {
      const x = i * step;
      const y = h - ((p.visibility_score - min) / range) * h;
      return `${x},${y}`;
    }).join(" ");
    const delta = values[values.length - 1] - values[values.length - 2];
    const dates = history.map((p) => new Date(p.created_at));

    /* Where a platform change falls on this line.

       Positioned by time rather than by index, because the runs are not evenly
       spaced: placing an event at "between the third and fourth dot" would put
       a fixed date in a different spot every time a run is added. Events
       outside the span are dropped rather than clamped to an edge, which would
       claim they happened during a window they did not. */
    const first = dates[0].getTime();
    const last = dates[dates.length - 1].getTime();
    const span = Math.max(last - first, 1);
    const marks = eventsBetween(dates[0], dates[dates.length - 1]).map((e) => {
      const at = Date.parse(e.date);
      const end = e.endsOn ? Date.parse(e.endsOn) : at;
      return {
        event: e,
        x: ((Math.max(at, first) - first) / span) * w,
        // A fortnight-long rollout is a band, not a line: the whole window is
        // unreliable, and a single stroke would say otherwise.
        width: ((Math.min(end, last) - Math.max(at, first)) / span) * w,
      };
    });
    return { points, delta, dates, marks, w, h };
  }, [history]);

  /* ────────────────────────────────────────────────────────────
     Recommendations view
     ──────────────────────────────────────────────────────────── */
  if (view === "recommendations") {
    /* Three things a recommendation can ask of you, and the five sorting
       buckets live inside them. Fix keeps its three sub-labels: "add these
       phrases" and "rewrite this page" are both edits to a page you own, but
       they are not the same afternoon's work. */
    const areas: {
      id: string; title: string; desc: string;
      /* Measured findings for this area, shown above the written items. Same
         rule as the page check at the top of the screen: a fact outranks a
         suggestion, so it goes first. */
      measured?: ReactNode;
      groups: { key: keyof typeof recCategories; label?: string }[];
    }[] = [
      {
        id: "area-fix", title: t.areaFix, desc: t.areaFixDesc,
        groups: [
          { key: "technical", label: t.catTechnical },
          { key: "content", label: t.catContent },
          { key: "keywords", label: t.catKeywords },
        ],
      },
      {
        id: "area-build", title: t.areaBuild, desc: t.areaBuildDesc,
        measured: <FormatGap src={sourceChecks} t={t} />,
        groups: [{ key: "authority" }],
      },
      {
        id: "area-influence", title: t.areaInfluence, desc: t.areaInfluenceDesc,
        measured: (
          <>
            <InfluenceSources src={sourceChecks} data={data} t={t} />
            {/* Owner-gated with the keyword panel: every run is a paid lookup,
                and the spend is the thing that has an owner. */}
            {canKeywords && <DemandGap data={data} t={t} lang={lang} />}
          </>
        ),
        groups: [{ key: "mentions" }],
      },
    ];

    const navItems: NavItem[] = [
      { kind: "anchor", id: "sec-page-check", label: t.menuPageCheck },
      /* A link, not an anchor: the panel below belongs to this audit and opens
         on its market, and the question "is this phrase worth going after"
         usually arrives without an audit attached. */
      ...(canKeywords ? [{ kind: "link" as const, href: lang === "ru" ? "/ru/keywords" : "/keywords", label: t.menuKeywords }] : []),
      { kind: "anchor", id: "area-fix", label: t.menuFix },
      { kind: "anchor", id: "area-build", label: t.menuBuild },
      { kind: "anchor", id: "area-influence", label: t.menuInfluence },
    ];

    return (
      <div className="min-h-screen bg-white text-neutral-900">
        <header className="sticky top-0 z-40 border-b border-neutral-100 bg-white/90 backdrop-blur">
          <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
            <button onClick={() => setView("overview")} className="flex items-center gap-2 text-sm text-neutral-500 hover:text-neutral-900">
              <ArrowLeft className="h-4 w-4" /> {t.backToDashboard}
            </button>
            <LangSwitch lang={lang} setLang={setLang} />
          </div>
        </header>
        <div className="mx-auto flex max-w-6xl gap-8 px-6 py-10">
        <SideNav items={navItems} open={navOpen} toggle={toggleNav} t={t} onProjects={onProjects} />
        <main className="min-w-0 flex-1">
          <h1 className="text-2xl font-bold">{t.recommendationsTitle}</h1>
          <p className="mt-1 text-sm text-neutral-500">{t.recommendationsSub}</p>

          {/* ── Measured from the page. Sits above the model-written items
                because a fact about the markup outranks a suggestion. ── */}
          <section id="sec-page-check" className="mt-8 scroll-mt-24 rounded-2xl border border-neutral-150 bg-neutral-50/60 p-6">
            <h2 className="text-lg font-semibold">{t.pageCheckTitle}</h2>
            <p className="mt-1 text-sm text-neutral-500">{t.pageCheckSub}</p>

            <label className="mt-5 block">
              <span className="mb-1 block text-xs text-neutral-500">{t.pageCheckUrlLabel}</span>
              {/* The field is prefilled with the homepage because that is the
                  one URL the audit knows. Which is the opposite of the advice,
                  so the advice is next to the field and not hidden in a state
                  that disappears the moment anything has been checked. */}
              <span className="mb-2 block max-w-xl text-xs leading-relaxed text-neutral-400">{t.pageCheckUrlHint}</span>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  value={pageUrl}
                  onChange={(e) => setPageUrl(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); runPageCheck(); } }}
                  placeholder="https://example.com/products/loyalty/"
                  className="h-11 w-full rounded-lg border border-neutral-200 bg-white px-4 text-sm outline-none focus:border-neutral-900"
                />
                <button
                  onClick={runPageCheck}
                  disabled={pageChecking || !pageUrl.trim()}
                  className="h-11 shrink-0 rounded-lg bg-neutral-900 px-5 text-sm font-medium text-white hover:bg-neutral-800 disabled:opacity-50"
                >
                  {pageChecking ? t.pageCheckRunning : pageCheck ? t.pageCheckRerun : t.pageCheckRun}
                </button>
              </div>
            </label>

            {!pageCheck && !pageChecking && !pageCheckError && (
              <p className="mt-3 text-xs text-neutral-400">{t.pageCheckNotChecked}</p>
            )}
            {pageChecking && <WaitingSteps steps={t.waitPageCheck} className="mt-4" />}
            {pageCheckError && (
              <p className="mt-3 rounded-lg border border-red-100 bg-red-50 p-3 text-sm text-red-700">
                {t.pageCheckFailed} — {pageCheckError}
              </p>
            )}

            {pageCheck && (pageCheck.findings || []).length === 0 && (
              <p className="mt-4 rounded-xl border border-dashed border-neutral-200 bg-white p-4 text-sm text-neutral-500">
                {t.pageCheckNoFindings}
              </p>
            )}

            {pageCheck && (pageCheck.findings || []).length > 0 && (
              <div className="mt-5 space-y-4">
                {(pageCheck.findings || []).map((f) => {
                  const dot = f.severity === "high" ? "bg-red-500" : f.severity === "medium" ? "bg-amber-500" : "bg-neutral-400";
                  const label = f.severity === "high" ? t.high : f.severity === "medium" ? t.medium : t.low;
                  const loc = localizeFinding(f, lang);
                  return (
                    <article key={f.id} className="rounded-xl border border-neutral-150 bg-white p-5">
                      <div className="flex items-center gap-2">
                        <span className={`h-2 w-2 rounded-full ${dot}`} />
                        <span className="text-xs font-medium text-neutral-500">{label}</span>
                      </div>
                      <h3 className="mt-2 text-sm font-semibold text-neutral-900">{loc.title}</h3>

                      <p className="mt-3 text-xs font-medium uppercase tracking-widest text-neutral-400">{t.pageCheckFound}</p>
                      <p className="mt-1 text-sm text-neutral-800">{loc.found}</p>

                      <p className="mt-3 text-xs font-medium uppercase tracking-widest text-neutral-400">{t.pageCheckWhy}</p>
                      <p className="mt-1 text-sm text-neutral-600">{loc.why}</p>

                      {f.changes.length > 0 && (
                        <>
                          <p className="mt-4 text-xs font-medium uppercase tracking-widest text-neutral-400">{t.pageCheckChange}</p>
                          <div className="mt-2 space-y-3">
                            {f.changes.map((c, i) => (
                              <div key={i} className="rounded-lg border border-neutral-100 bg-neutral-50 p-3">
                                <p className="text-xs text-neutral-500">{c.field} — {(lang === "ru" && WHERE_RU[c.field]) || c.where}</p>
                                {c.current && (
                                  <p className="mt-2 text-sm text-neutral-500">
                                    <span className="text-xs uppercase tracking-wide text-neutral-400">{t.pageCheckNow}</span>{" "}
                                    <span className="line-through decoration-neutral-300">{c.current}</span>
                                  </p>
                                )}
                                <p className="mt-1 whitespace-pre-wrap text-sm font-medium text-neutral-900">
                                  <span className="text-xs uppercase tracking-wide text-neutral-400">{t.pageCheckInstead}</span>{" "}
                                  {c.proposed}
                                </p>
                              </div>
                            ))}
                          </div>
                        </>
                      )}

                      {f.affects_prompts.length > 0 && (
                        <details className="mt-4">
                          <summary className="cursor-pointer text-xs text-neutral-500 hover:text-neutral-900">
                            {t.pageCheckAffects(f.affects_prompts.length)}
                          </summary>
                          <ul className="mt-2 space-y-1">
                            {f.affects_prompts.map((q, i) => (
                              <li key={i} className="text-sm text-neutral-600">— {q}</li>
                            ))}
                          </ul>
                        </details>
                      )}

                      {f.competitors_doing_it.length > 0 && (
                        <p className="mt-3 text-xs text-neutral-500">
                          {t.pageCheckRivals}: {f.competitors_doing_it.join(", ")}
                        </p>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* The cluster volume bar stood here. Parked, not deleted: the
                backend still computes `clusters` and the payload still carries
                them, so it comes back as one line of JSX. It is coming back
                inside Build, where "this group of questions has demand and you
                have no page for it" is the recommendation rather than a chart
                beside one. */}

          {/* Owner-only, because this panel fires fresh paid lookups on demand.
              Figures computed during an audit the customer already paid for are
              not gated — the spend, not the data, is what has an owner. */}
          {canKeywords && (<>
          {/* ── Keyword research. Deliberately next to the page check rather
                than among the written recommendations: both are measured
                numbers, and the model-written items below are suggestions. ── */}
          <section className="mt-8 rounded-2xl border border-neutral-150 bg-neutral-50/60 p-6">
            <div className="flex items-baseline justify-between gap-4">
              <h2 className="text-lg font-semibold">{t.kwTitle}</h2>
              {/* A plain anchor rather than a router Link: this panel is the
                  only part of the dashboard that would need the router, and a
                  full load costs nothing on a page people leave anyway. */}
              <a
                href={lang === "ru" ? "/ru/keywords" : "/keywords"}
                className="shrink-0 text-xs text-neutral-500 underline hover:text-neutral-900"
              >
                {t.kwFullTool}
              </a>
            </div>
            <p className="mt-1 text-sm text-neutral-500">{t.kwSub}</p>

            <label className="mt-5 block">
              <span className="mb-1 block text-xs text-neutral-500">{t.kwLabel}</span>
              <textarea
                value={kwText}
                onChange={(e) => setKwText(e.target.value)}
                rows={4}
                placeholder={t.kwPlaceholder}
                className="w-full rounded-lg border border-neutral-200 px-3 py-2 text-sm outline-none focus:border-neutral-900"
              />
            </label>
            <div className="mt-2 flex flex-wrap items-end gap-3">
              <label className="block">
                <span className="mb-1 block text-xs text-neutral-500">{t.kwMarket}</span>
                <select
                  value={kwMarket}
                  onChange={(e) => setKwMarket(e.target.value)}
                  className="h-10 rounded-lg border border-neutral-200 bg-white px-3 text-sm outline-none focus:border-neutral-900"
                >
                  {/* Until the list arrives, the audit's own market is the only
                      honest option — better one real choice than a guessed set. */}
                  {(markets.length ? markets : [{ code: kwMarket, name: kwMarket }])
                    .map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}
                </select>
              </label>
              <button
                onClick={runKeywords}
                disabled={kwLoading || !kwText.trim()}
                className="h-10 rounded-lg bg-neutral-900 px-5 text-sm font-medium text-white hover:bg-neutral-800 disabled:opacity-50"
              >
                {kwLoading ? t.kwRunning : t.kwRun}
              </button>
            </div>
            {kwError && <p className="mt-2 text-xs text-red-600">{kwError}</p>}

            {kwRows.length > 0 && (
              <>
                <table className="mt-5 w-full text-sm">
                  <thead>
                    <tr className="border-b border-neutral-200 text-left text-xs text-neutral-400">
                      <th className="pb-2 font-medium">{t.kwColKeyword}</th>
                      <th className="pb-2 pl-4 text-right font-medium" title={t.volumeTitle}>{t.colVolume}</th>
                      <th className="pb-2 pl-4 text-right font-medium" title={t.kwDifficultyTitle}>{t.kwColDifficulty}</th>
                      <th className="pb-2 pl-4 text-right font-medium" title={t.kwCpcTitle}>{t.kwColCpc}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {kwRows.map((r, i) => (
                      <tr key={i} className="border-b border-neutral-100 last:border-0">
                        <td className="py-2 pr-3 text-xs">
                          {r.keyword}
                          {r.too_long && <span className="ml-2 text-[10px] text-neutral-400">{t.kwTooLong}</span>}
                        </td>
                        <td className="py-2 pl-4 text-right text-xs tabular-nums">
                          {typeof r.search_volume === "number"
                            ? r.search_volume.toLocaleString(lang === "ru" ? "ru-RU" : "en-US")
                            : <span className="text-neutral-300">—</span>}
                        </td>
                        {/* 0 is a real difficulty, so it must not fall into the dash. */}
                        <td className="py-2 pl-4 text-right text-xs tabular-nums">
                          {typeof r.keyword_difficulty === "number"
                            ? r.keyword_difficulty
                            : <span className="text-neutral-300">—</span>}
                        </td>
                        <td className="py-2 pl-4 text-right text-xs tabular-nums">
                          {typeof r.cpc === "number"
                            ? `$${r.cpc.toFixed(2)}`
                            : <span className="text-neutral-300">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="mt-3 text-[11px] leading-relaxed text-neutral-400">{t.kwFootnote(markets.find((m) => m.code === kwMarket)?.name || kwMarket)}</p>
              </>
            )}
          </section>
          </>)}

          <p className="mt-12 text-xs font-medium uppercase tracking-widest text-neutral-400">{t.pageCheckWrittenBelow}</p>
          <div className="mt-4 space-y-10">
            {areas.map((area) => {
              /* Every bucket in the area, so an area with nothing in it says so
                 once instead of three times. */
              const groups = area.groups
                .map((g) => ({ ...g, items: recCategories[g.key] }))
                .filter((g) => g.items.length > 0);

              return (
                <section key={area.id} id={area.id} className="scroll-mt-24">
                  <div className="border-b border-neutral-150 pb-3">
                    <h2 className="text-lg font-semibold">{area.title}</h2>
                    <p className="mt-1 max-w-2xl text-sm text-neutral-500">{area.desc}</p>
                  </div>

                  {area.measured}

                  {/* Only when the area has nothing at all. An area carrying a
                      measured block is not empty just because the model wrote
                      no prose for it. */}
                  {groups.length === 0 && !area.measured && (
                    <p className="mt-4 rounded-xl border border-dashed border-neutral-200 p-4 text-sm text-neutral-400">{t.noRecsYet}</p>
                  )}

                  {groups.map((g) => (
                    <div key={g.key} className="mt-5">
                      {/* The sub-label is dropped where an area holds a single
                          bucket — a heading over its own only child is noise. */}
                      {g.label && area.groups.length > 1 && (
                        <p className="mb-2 text-xs font-medium uppercase tracking-widest text-neutral-400">{g.label}</p>
                      )}
                      <div className="space-y-3">
                        {g.items.map((rec, i) => {
                          const dot = rec.priority === t.high ? "bg-red-500" : rec.priority === t.medium ? "bg-amber-500" : "bg-green-500";
                          return (
                            <article key={i} className="rounded-xl border border-neutral-150 bg-white p-5">
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                <span className="flex items-center gap-2">
                                  <span className={`h-2 w-2 rounded-full ${dot}`} />
                                  <span className="text-xs font-medium text-neutral-500">{rec.priority}</span>
                                </span>
                                {/* Blank when the model did not say. An effort
                                    nobody estimated is worse than none. */}
                                {rec.effort && (
                                  <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-[11px] text-neutral-500">{rec.effort}</span>
                                )}
                              </div>

                              {/* The instruction carries the weight; the
                                  reasoning sits under it where it can be
                                  skipped. Both used to be one grey paragraph
                                  with the field labels still inside it. */}
                              {/* Capped rather than filling the card: these run
                                  two or three sentences, and an 850px line is
                                  where the eye loses the start of the next. */}
                              <p className="mt-2.5 max-w-3xl text-sm font-medium leading-relaxed text-neutral-900">{rec.action}</p>
                              {rec.why && (
                                <p className="mt-2 max-w-3xl text-sm leading-relaxed text-neutral-500">
                                  <span className="text-xs uppercase tracking-wide text-neutral-400">{t.recWhy}</span>{" "}
                                  {rec.why}
                                </p>
                              )}
                            </article>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </section>
              );
            })}
          </div>
        </main>
        </div>
      </div>
    );
  }

  /* ────────────────────────────────────────────────────────────
     Uncovered / covered prompts drill-down view
     ──────────────────────────────────────────────────────────── */
  if (view === "competitors") {
    return <CompetitorPrompts data={data} t={t} lang={lang} setLang={setLang} onBack={() => setView("overview")} addBox={addBox} />;
  }

  if (view === "uncovered" || view === "covered" || view === "open" || view === "all") {
    const isUncovered = view === "uncovered";
    const isOpen = view === "open";
    const isAll = view === "all";
    const listRows = isAll ? allPrompts
      : isOpen ? openPrompts : isUncovered ? uncoveredPrompts : bestCoveredPrompts;
    return (
      <div className="min-h-screen bg-white text-neutral-900">
        <header className="sticky top-0 z-40 border-b border-neutral-100 bg-white/90 backdrop-blur">
          <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
            <button onClick={() => setView("overview")} className="flex items-center gap-2 text-sm text-neutral-500 hover:text-neutral-900">
              <ArrowLeft className="h-4 w-4" /> {t.backToDashboard}
            </button>
            <LangSwitch lang={lang} setLang={setLang} />
          </div>
        </header>
        <main className="mx-auto max-w-4xl px-6 py-10">
          <h1 className="text-xl font-semibold">{isAll ? t.allPromptsTitle : isOpen ? t.openTitle : isUncovered ? t.uncoveredTitle : t.bestCoveredTitle}</h1>
          <p className="mt-1 text-sm text-neutral-500">
            {isAll ? t.allPromptsSub : isOpen ? t.openSub(openPrompts.length) : isUncovered ? t.uncoveredSub(uncoveredPrompts.length) : ""}
          </p>
          {/* How much of the audit this page is.

              Each of these three pages shows one bucket, and none of them said
              so. A reader who loaded ten prompts and counts four here concludes
              six are missing — which has now happened twice, to the person who
              knows this tool best. The three add up to the whole run, and
              saying which part is in front of you costs one line. */}
          {!isAll && (
            <p className="mt-1 text-xs text-neutral-400">
              {t.bucketOfAll(listRows.length, data.results.length)}{" "}
              <button onClick={() => setView("all")} className="underline hover:text-neutral-900">
                {t.seeAllPrompts}
              </button>
            </p>
          )}

          {listRows.length === 0 ? (
            <p className="mt-6 rounded-xl border border-dashed border-neutral-200 p-6 text-center text-sm text-neutral-400">
              {isOpen ? t.openEmpty : isUncovered ? t.uncoveredEmpty : t.bestCoveredEmpty}
            </p>
          ) : (
            <div className="mt-6 divide-y divide-neutral-100 overflow-hidden rounded-2xl border border-neutral-150">
              {listRows.map((p, i) => (
                <PromptRow key={i} result={p.result} t={t} tab={tab} ran={ran} modelsUsed={data.models_used} runDate={runDate} />
              ))}
            </div>
          )}

          {isUncovered && (
            <button onClick={() => setView("recommendations")} className="mt-6 text-sm text-neutral-500 hover:text-neutral-900">{t.howToFix}</button>
          )}

          {addBox}
        </main>
      </div>
    );
  }

  /* ────────────────────────────────────────────────────────────
     Overview
     ──────────────────────────────────────────────────────────── */
  return (
    <div className="min-h-screen bg-white text-neutral-900">
      <header className="sticky top-0 z-40 border-b border-neutral-100 bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
          <button onClick={onBack} className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-neutral-900 text-white"><span className="text-sm font-bold">N</span></div>
            <span className="text-lg font-semibold">{brandName}</span>
          </button>
          <div className="flex items-center gap-3">
            {/* In the header, not beside the sources table: this is the whole
                run, and it should not be reachable only from a panel about
                something else — nor gated on a page check the reader may never
                have run. */}
            <button
              onClick={downloadPromptsCsv}
              className="rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium
                         text-neutral-700 transition hover:border-neutral-500 hover:text-neutral-900"
            >
              {t.csvPrompts}
            </button>
            <LangSwitch lang={lang} setLang={setLang} />
            <button onClick={onBack} className="flex items-center gap-1.5 text-sm text-neutral-400 hover:text-neutral-900"><ArrowLeft className="h-4 w-4" /> {t.back}</button>
          </div>
        </div>
      </header>

      {/* Everything on this page is one long column, and until now the only way
          to reach the bottom of it was to scroll past the top of it. The nav is
          a plain anchor list rather than routing: the sections are all already
          rendered, so there is nothing to load and nothing to get out of sync. */}
      <div className="mx-auto flex max-w-6xl gap-8 px-6 py-10">
        <SideNav
          open={navOpen}
          toggle={toggleNav}
          t={t}
          onProjects={onProjects}
          items={[
            { kind: "anchor", id: "sec-score", label: t.menuScore },
            { kind: "anchor", id: "sec-rivals", label: t.menuRivals },
            { kind: "anchor", id: "sec-sov", label: t.menuSov },
            { kind: "anchor", id: "sec-covered", label: t.menuCovered },
            { kind: "anchor", id: "sec-sources", label: t.menuSources },
            { kind: "anchor", id: "sec-history", label: t.menuHistory },
            { kind: "anchor", id: "sec-citations", label: t.menuCitations },
            { kind: "anchor", id: "sec-recs", label: t.menuRecs },
          ]}
        />

        <main className="min-w-0 flex-1">

        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">{data.brand}</h1>
            <p className="text-xs text-neutral-400">
              {runDate}{data.category ? ` · ${data.category}` : ""}
              {/* A score without its market is not comparable to anything. */}
              {data.country ? ` · ${data.country}` : ""}
            </p>
          </div>
          <ModelSwitcher tab={tab} setTab={setTab} t={t} ran={ran} silent={silent} />
        </div>

        {/* A model this audit never measured, which exists now.

            Not amber: nothing went wrong here. An audit run before a model
            was added is not a damaged audit, and colouring it like a failure
            would say otherwise. Offered rather than applied, because it costs
            money and the reader decides.

            Only the gaps are bought, so adding a model to a finished audit
            costs that model's ten prompts and leaves every answer already
            paid for exactly where it is. */}
        {unmeasuredModels.length > 0 && (
          <div className="mb-6 rounded-xl border border-neutral-200 bg-neutral-50 px-4 py-3">
            <p className="text-sm text-neutral-700">
              {t.modelsNotMeasured(unmeasuredModels.map((m) => m.label).join(", "))}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                onClick={() => retryModels(unmeasuredModels.map((m) => m.key))}
                disabled={retrying}
                className="rounded-lg bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white
                           transition hover:bg-neutral-800 disabled:opacity-60"
              >
                {retrying ? t.retryModelsBusy : t.addModelsCta}
              </button>
              <span className="text-xs text-neutral-500">{t.addModelsHint}</span>
            </div>
            {retryError && (
              <p className="mt-2 text-xs text-neutral-700">{retryError}</p>
            )}
          </div>
        )}

        {/* What the platforms were doing when this run was measured.

            The history chart marks these on a trend, but a single audit is
            read on its own at least as often, and on its own there was nothing
            to say the week it belongs to was unusual. Neutral, not amber:
            nothing failed. It is the context a number needs before anyone
            draws a conclusion from it. */}
        {runEvents.length > 0 && (
          <div className="mb-6 rounded-xl border border-neutral-200 bg-neutral-50 px-4 py-3">
            <p className="text-xs font-medium text-neutral-500">{t.platformEventsHeading}</p>
            <ul className="mt-2 space-y-1.5">
              {runEvents.map((e, i) => (
                <li key={i} className="text-xs leading-snug text-neutral-600">
                  <a href={e.source} target="_blank" rel="noopener noreferrer"
                     className="font-medium underline decoration-neutral-300 hover:decoration-neutral-500">
                    {e.label[lang]}
                  </a>
                  <span className="text-neutral-400">
                    {" · "}{new Date(e.date).toLocaleDateString()}
                    {e.endsOn && ` – ${new Date(e.endsOn).toLocaleDateString()}`}
                  </span>
                  <span className="block text-neutral-500">{e.note[lang]}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {failedModels.length > 0 && (
          <div className="mb-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
            <p className="text-sm text-amber-800">{t.modelFailed(failedModels.map((f) => f.label).join(", "))}</p>
            {/* The reason was in the payload all along and never shown, so the
                only way to find out why a model went quiet was to call the API
                by hand — which now needs a token. It is the provider's own
                words, so it is kept as a quotation rather than paraphrased. */}
            {failedModels.filter((f) => f.reason).map((f) => (
              <p key={f.label} className="mt-1 break-words font-mono text-[11px] leading-snug text-amber-700/90">
                {f.label}: {f.reason.slice(0, 300)}
              </p>
            ))}
            {/* The retry belongs here rather than in a menu: this box is where
                someone finds out a model is missing, and it is the moment they
                want it back. Most of these failures are the provider having a
                bad minute, so the second ask often simply works. */}
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                onClick={() => retryModels()}
                disabled={retrying}
                className="rounded-lg bg-amber-800 px-3 py-1.5 text-xs font-medium text-white
                           transition hover:bg-amber-900 disabled:opacity-60"
              >
                {retrying ? t.retryModelsBusy : t.retryModels}
              </button>
              <span className="text-xs text-amber-700/90">{t.retryModelsHint}</span>
            </div>
            {retryError && (
              <p className="mt-2 text-xs text-amber-900">{retryError}</p>
            )}
          </div>
        )}

        {/* Deliberately quieter than the amber box above: a smaller sample is
            worth saying, but it is not the same event as a model going silent,
            and two identical warnings would teach the reader to skim both. */}
        {(partialModels.length > 0 || absentModels.length > 0) && (
          <div className="mb-6 space-y-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
            {/* The finding first, the caveat second. "No overview exists here"
                tells the reader something about their market; "we got fewer
                answers than we asked for" only tells them about the run. */}
            {absentModels.length > 0 && (
              <p className="text-sm text-slate-700">{t.modelAbsent(absentModels.join(", "))}</p>
            )}
            {partialModels.length > 0 && (
              <p className="text-sm text-slate-700">{t.modelPartial(partialModels.join(", "))}</p>
            )}
          </div>
        )}

        {/* 3 metric cards */}
        {data.needs_description && (
          <div className="mb-6 rounded-2xl border border-amber-200 bg-amber-50/60 p-4">
            <p className="text-sm font-medium text-amber-900">{t.unknownCategory}</p>
            <p className="mt-1 text-xs text-amber-800">{t.unknownCategoryWhy(data.site_issue || "")}</p>
          </div>
        )}

        <div id="sec-score" className="mb-6 scroll-mt-24 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
            <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{t.aiVisibilityScore}</p>
            <div className="mt-2 text-5xl font-bold tracking-tight">{metrics.scorePct}%</div>
            {/* What the percentage is a percentage of. Without it the headline
                number cannot be checked against the lists further down. */}
            <p className="mt-1 text-balance text-xs text-neutral-400">{t.mentionRateSub(metrics.named, metrics.answers)}</p>
            <p className="text-balance text-xs text-neutral-400">{t.vsCompetitorsAvg(metrics.competitorAvg)}</p>
          </div>

          <div className="rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
            <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{t.citationsCard}</p>
            <div className="mt-2 text-5xl font-bold tracking-tight">{metrics.citationCount}</div>
            <p className="mt-1 text-balance text-xs text-neutral-400">{t.citationsCardSub(metrics.withLinkPct)}</p>
            {metrics.topRivalsByCitations.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {metrics.topRivalsByCitations.map((c) => (
                  <span key={c.name} className="rounded-full border border-neutral-200 px-2.5 py-1 text-[11px] text-neutral-500">
                    {c.name} <b className="font-medium text-neutral-900">{c.mentions_with_link}</b>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Was a button that scrolled to the table below. That table lists the
              domains the models read, not the answers that named you without a
              link, so the click promised one thing and delivered another. The
              table keeps its own "view all". */}
          <div className="rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
            <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{t.mentionsNoLinkCard}</p>
            <div className="mt-2 text-5xl font-bold tracking-tight">{metrics.bareMentionCount}</div>
            <p className="mt-1 text-balance text-xs text-neutral-400">{t.mentionsNoLinkSub(metrics.noLinkPct)}</p>
            {metrics.topRivalsByBareMentions.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {metrics.topRivalsByBareMentions.map((c) => (
                  <span key={c.name} className="rounded-full border border-neutral-200 px-2.5 py-1 text-[11px] text-neutral-500">
                    {c.name} <b className="font-medium text-neutral-900">{c.mentions_without_link}</b>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Bing search, measured on a different question and kept apart.

            Deliberately outside the three-card row above and styled as one
            wide strip rather than a fourth tile. A fourth tile beside the
            headline would invite the eye to average them, and these two
            numbers cannot be averaged: one is what assistants say when asked
            a sentence, the other is what Bing summarises when typed a phrase.
            The sentence under it says so rather than leaving it to be
            inferred from a tooltip nobody opens. */}
        {bingSearch && (
          <div className="mb-6 rounded-2xl border border-dashed border-neutral-200 bg-white p-6">
            <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
              <div>
                <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{t.bingSearchCard}</p>
                <div className="mt-2 flex items-baseline gap-3">
                  <span className="text-4xl font-bold tracking-tight">{bingSearch.score}%</span>
                  <span className="text-xs text-neutral-400">
                    {t.bingSearchSub(bingSearch.named, bingSearch.answers)}
                  </span>
                </div>
              </div>
              {bingSearch.absent > 0 && (
                <p className="text-xs text-neutral-400">
                  {t.bingSearchAbsent(bingSearch.absent, bingSearch.asked)}
                </p>
              )}
            </div>
            <p className="mt-3 max-w-2xl text-xs leading-relaxed text-neutral-400">
              {t.bingSearchNote}
            </p>
          </div>
        )}

        {/* Where you stand vs competitors */}
        <div className="mb-6 rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
          <div className="mb-4 flex items-center justify-between">
            <p id="sec-rivals" className="scroll-mt-24 text-xs font-medium uppercase tracking-widest text-neutral-400">{t.comparedTo}</p>
            <div className="flex flex-col items-end gap-1">
              <button onClick={() => setView("competitors")} className="flex items-center gap-1 text-xs text-neutral-500 hover:text-neutral-900">
                {t.seeUncovered} <ChevronRight className="h-3 w-3" />
              </button>
              {openPrompts.length > 0 && (
                <button onClick={() => setView("open")} className="flex items-center gap-1 text-xs text-neutral-400 hover:text-neutral-900">
                  {t.openTitle} · {openPrompts.length} <ChevronRight className="h-3 w-3" />
                </button>
              )}
              {/* Never conditional. The other two links come and go with their
                  buckets, and between them they can hide the whole run. */}
              <button onClick={() => setView("all")} className="flex items-center gap-1 text-xs text-neutral-400 hover:text-neutral-900">
                {t.allPromptsTitle} · {data.results.length} <ChevronRight className="h-3 w-3" />
              </button>
            </div>
          </div>
          <div className="space-y-2">
            {rankingForTab.slice(0, 5).map((stat) => {
              // Counts, not percentages: "0 of 18" gives the gap a size you can
              // aim at, where "0%" is just a score you are losing.
              /* The count itself, against the same denominator as the cards.
                 This used to rebuild the count from the rounded percentage and
                 multiply it by PROMPTS, while the rate is over ANSWERS — so a
                 rival named in one of three answers came out as round(0.33 × 1)
                 = "0 of 1" on the bar while the card above said the competitor
                 average was 33%. Two numbers from the same data, contradicting
                 each other on the same screen. */
              const total = metrics.answers || data.total_prompts || 1;
              const covered = stat.total_mentions;
              const max = Math.max(...rankingForTab.map((s) => s.mention_rate), 1);
              const empty = covered === 0;
              return (
                <div key={stat.name} className="flex items-center gap-3">
                  <span className="w-28 shrink-0 truncate text-xs font-medium">
                    {stat.name}
                    {stat.is_your_brand && <span className="ml-1 rounded-full bg-neutral-900 px-1.5 py-0.5 text-[10px] text-white">{t.you}</span>}
                  </span>
                  {empty ? (
                    <div className="h-2 flex-1 rounded-full border border-dashed border-neutral-300" />
                  ) : (
                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-neutral-100">
                      <div className={`h-full rounded-full ${stat.is_your_brand ? "bg-neutral-900" : "bg-neutral-300"}`} style={{ width: `${(stat.mention_rate / max) * 100}%` }} />
                    </div>
                  )}
                  {/* Wide enough for the numbers this now produces, and tabular so every
    row is the same width whatever digits it holds.

    w-14 was 56px against "58 of 175" at 52.7 — inside, but by two
    pixels, and the spread between rows is 2.5: "13 of 175" measures
    50.2 and "58 of 175" 52.7. So in a font a shade wider than this
    one measured in, some rows wrapped and others did not, and the
    column came out ragged for no reason a reader could see.

    Fifty prompts across nine engines put three digits on the left of
    that "of" as a matter of course, and "137 of 175" overflows 56px
    in any font. nowrap so it can never break again whatever the copy
    or the language does — Russian "из" is wider than "of". */}
                  <span className="w-20 shrink-0 whitespace-nowrap text-right text-xs font-semibold tabular-nums">{t.ofTotal(covered, total)}</span>
                </div>
              );
            })}
          </div>
          {data.competitor_ranking.some((s) => s.is_your_brand && s.mention_rate === 0) && (
            <p className="mt-1.5 pl-[7.75rem] text-[10px] text-neutral-400">{t.wholeBarAvailable}</p>
          )}
          <button onClick={() => setView("recommendations")} className="mt-3 block w-full text-right text-xs text-neutral-400 hover:text-neutral-900">{t.howToFix}</button>
        </div>

        {/* ── Share of voice. Visibility says how often this brand was
              named; this says how much of the conversation it held. A brand
              named in half the answers looks strong until the other half named
              four rivals each. ── */}
        {data.share_of_voice && data.share_of_voice.brands.length > 1 && (
        <div id="sec-sov" className="mb-6 scroll-mt-24 rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
          <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{t.sovTitle}</p>

          {data.share_of_voice.total === 0 ? (
            /* Nobody was named at all. Printing 0% here would be a measurement
               claim where there was no measurement. */
            <p className="mt-3 text-sm text-neutral-400">{t.sovNobody}</p>
          ) : (
            <>
              <p className="mt-2 text-4xl font-bold tracking-tight">
                {data.share_of_voice.yours ?? 0}%
              </p>
              <p className="mt-1 text-xs text-neutral-500">
                {t.sovSub(
                  data.share_of_voice.brands.find((b) => b.is_your_brand)?.mentions ?? 0,
                  data.share_of_voice.total,
                  data.share_of_voice.brands.filter((b) => b.mentions > 0).length,
                )}
              </p>

              <div className="mt-5 space-y-1.5">
                {data.share_of_voice.brands.filter((b) => b.mentions > 0).slice(0, 8).map((b) => (
                  <div key={b.name} className="grid grid-cols-[130px_1fr_auto] items-center gap-3">
                    <p className={`truncate text-xs ${b.is_your_brand ? "font-medium text-neutral-900" : "text-neutral-500"}`}>
                      {statLabel(b.name, b.is_your_brand, t.you)}
                    </p>
                    <div className="h-2 w-full rounded-full bg-neutral-100">
                      <div
                        className={`h-2 rounded-full ${b.is_your_brand ? "bg-neutral-900" : "bg-neutral-300"}`}
                        style={{ width: `${b.share ?? 0}%` }}
                      />
                    </div>
                    <p className="w-20 whitespace-nowrap text-right text-[11px] tabular-nums text-neutral-400">
                      {b.share}% · {b.mentions}
                    </p>
                  </div>
                ))}
              </div>

              {/* The denominator, said out loud. A share is meaningless without
                  it, and this one deliberately counts brands nobody asked us to
                  track — which is why it is lower than a tracked-only figure
                  would be, and why it is the honest one. */}
              <p className="mt-4 text-[11px] leading-relaxed text-neutral-400">{t.sovDenominator}</p>
            </>
          )}
        </div>
        )}

        {/* Competitive landscape */}
        {landscapeRows.length > 1 && (
          <div className="mb-6 rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
            <p className="text-sm font-medium">{t.landscapeTitle}</p>
            <p className="mt-0.5 text-xs text-neutral-400">{t.landscapeSub}</p>

            <div className="mt-4 space-y-2.5">
              {landscapeRows.map((b) => (
                <div key={b.name} className="grid grid-cols-[130px_1fr_auto] items-center gap-3">
                  <p className={`truncate text-xs ${b.is_your_brand ? "font-medium text-neutral-900" : "text-neutral-500"}`}>
                    {statLabel(b.name, b.is_your_brand, t.you)}
                  </p>

                  {/* Two bars, stacked, sharing one track. Cited sits on top
                      because it is the stronger outcome, and a brand with
                      nothing still gets an empty track rather than vanishing —
                      absence is part of the comparison. */}
                  <div className="space-y-1">
                    <div className="h-2 w-full rounded-full bg-neutral-100">
                      <div
                        className={`h-2 rounded-full ${b.is_your_brand ? "bg-neutral-900" : "bg-neutral-400"}`}
                        style={{ width: `${b.citedPct}%` }}
                        title={t.landscapeCited(b.mentions_with_link, data.answers || 0)}
                      />
                    </div>
                    <div className="h-2 w-full rounded-full bg-neutral-100">
                      <div
                        className={`h-2 rounded-full ${b.is_your_brand ? "bg-neutral-400" : "bg-neutral-200"}`}
                        style={{ width: `${b.barePct}%` }}
                        title={t.landscapeBare(b.mentions_without_link, data.answers || 0)}
                      />
                    </div>
                  </div>

                  <p className="whitespace-nowrap text-[11px] tabular-nums text-neutral-400">
                    {b.mentions_with_link} / {b.mentions_without_link}
                  </p>
                </div>
              ))}
            </div>

            <p className="mt-3 text-[11px] text-neutral-400">{t.landscapeLegend}</p>
          </div>
        )}

        {/* Best covered topics */}
        <div id="sec-covered" className="mb-6 scroll-mt-24 rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
          <div className="mb-3 flex items-center justify-between">
            <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{t.bestCoveredTitle}</p>
            {bestCoveredPrompts.length > 0 && (
              <button onClick={() => setView("covered")} className="flex items-center gap-1 text-xs text-neutral-500 hover:text-neutral-900">
                {t.seeResultsWithPrompts} <ChevronRight className="h-3 w-3" />
              </button>
            )}
          </div>
          {bestCoveredPrompts.length === 0 ? (
            <div>
              <p className="text-sm text-neutral-400">{t.bestCoveredEmpty}</p>
              <button onClick={() => setView("uncovered")} className="mt-2 text-xs text-neutral-500 hover:text-neutral-900">{t.seeCompetitorsDoBetter}</button>
            </div>
          ) : (
            <div className="divide-y divide-neutral-100 overflow-hidden rounded-xl border border-neutral-100">
              {bestCoveredPrompts.slice(0, 3).map((p, i) => (
                <button key={i} onClick={() => setView("covered")} className="flex w-full items-center justify-between bg-white px-4 py-2.5 text-left transition-colors hover:bg-neutral-50">
                  <span className="text-xs">{p.prompt}</span>
                  <span className="flex items-center gap-1 text-[11px] text-neutral-400">{t.seeAiResponse} <ChevronRight className="h-3 w-3" /></span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Distribution by LLM */}
        <div className="mb-6 rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
          <p className="mb-3 text-sm font-medium">{t.distributionTitle}</p>
          <div className="space-y-3">
            {[
              /* A fourth hand-written model list lived here, with Perplexity
                 nailed to "Pro" while the backend was already running it. Each
                 row is now a share of the answers THAT MODEL returned, not of
                 the prompts it was asked: a model that answered four of eight
                 and named the brand in two is at 50%, not 25%. Claude stays
                 locked because nothing behind it exists yet. */
              ...MODELS.map((m) => {
                const answered = answeredFor(data, m.key);
                const named = modelNamedCount(data, m.key);
                return {
                  label: m.label,
                  pct: answered ? Math.round((named / answered) * 100) : 0,
                  locked: false,
                  silent: answered === 0,
                  hidden: !ran.includes(m.key) && data.model_status?.[m.key]?.enabled === false,
                };
              }),
              { label: "Claude", pct: 0, locked: true, silent: false, hidden: false },
            ].filter((m) => !m.hidden).map((m) => (
              <div key={m.label} className="flex items-center gap-3">
                <span className="flex w-24 shrink-0 items-center gap-1 text-xs font-medium text-neutral-700">
                  {m.label}{m.locked && <Lock className="h-3 w-3 text-neutral-300" />}
                </span>
                <div className={`h-2 flex-1 overflow-hidden rounded-full ${m.silent ? "border border-dashed border-neutral-200" : "bg-neutral-100"}`}>
                  {!m.locked && !m.silent && <div className="h-full rounded-full bg-neutral-900" style={{ width: `${m.pct}%` }} />}
                </div>
                {/* A model that returned nothing has no percentage. Printing 0%
                    would read as "asked you about, never named you". */}
                <span className="w-10 shrink-0 text-right text-xs font-semibold text-neutral-500">
                  {m.locked ? t.proOnly : m.silent ? "—" : `${m.pct}%`}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* History */}
        <div id="sec-history" className="mb-6 scroll-mt-24 rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
          <div className="flex items-baseline justify-between">
            <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{t.history}</p>
            {historyGeom && (
              <span className={`text-xs ${historyGeom.delta >= 0 ? "text-emerald-600" : "text-red-500"}`}>
                {historyGeom.delta >= 0 ? "+" : ""}{historyGeom.delta}% {t.historyChange}
              </span>
            )}
          </div>
          {historyGeom ? (
            <>
              <svg viewBox="0 0 400 90" width="100%" height="90" preserveAspectRatio="none" className="mt-3">
                {/* Behind the line, never over it: this is context for the
                    measurement, not a competing reading of it. */}
                {historyGeom.marks.map((m, i) => (
                  m.width > 1
                    ? <rect key={i} x={m.x} y={0} width={m.width} height={historyGeom.h}
                            fill="#171717" opacity={0.06} />
                    : <line key={i} x1={m.x} x2={m.x} y1={0} y2={historyGeom.h}
                            stroke="#171717" strokeWidth={1} strokeDasharray="3 3" opacity={0.25} />
                ))}
                <polyline points={historyGeom.points} fill="none" stroke="#171717" strokeWidth={2.5} />
              </svg>
              <div className="mt-1 flex justify-between text-[10px] text-neutral-400">
                <span>{historyGeom.dates[0].toLocaleDateString()}</span>
                <span>{historyGeom.dates[historyGeom.dates.length - 1].toLocaleDateString()}</span>
              </div>
              {/* Named underneath rather than left as marks on a chart. A grey
                  band nobody can identify is decoration; the point is to be
                  able to say which two of the three causes were Google's. */}
              {historyGeom.marks.length > 0 && (
                <ul className="mt-3 space-y-1.5 border-t border-neutral-150 pt-3">
                  {historyGeom.marks.map((m, i) => (
                    <li key={i} className="text-[11px] leading-snug text-neutral-500">
                      <span className="text-neutral-400">
                        {new Date(m.event.date).toLocaleDateString()}
                        {m.event.endsOn && ` – ${new Date(m.event.endsOn).toLocaleDateString()}`}
                      </span>{" "}
                      <a href={m.event.source} target="_blank" rel="noopener noreferrer"
                         className="font-medium text-neutral-700 underline decoration-neutral-300 hover:decoration-neutral-500">
                        {m.event.label[lang]}
                      </a>
                      <span className="block text-neutral-400">{m.event.note[lang]}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <div className="mt-4">
              <p className="text-sm font-medium text-neutral-500">{t.historyNotEnough}</p>
              <p className="mt-1 text-xs text-neutral-400">{t.historyNotEnoughSub}</p>
            </div>
          )}
        </div>

        {/* What AI says */}
        <div className="mb-6 rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-medium">{t.responseHeading}</p>
            <span className="text-[11px] text-neutral-400">{t.runProvenance(data.models_used?.chatgpt ?? "ChatGPT", runDate)}</span>
          </div>
          {data.sample_quote ? (
            <>
              {/* Through the same cleaner the prompt excerpts use. The backend
                  strips markdown now, but every audit stored before it did
                  still carries "**" in this field, and those are the runs
                  someone opens from their projects list. Fixing it only on the
                  way in would leave the history broken. */}
              <p className="mt-3 text-sm italic text-neutral-600">"{excerptToNodes(data.sample_quote, 200)}"</p>
              <button onClick={() => setView("covered")} className="mt-3 text-xs text-neutral-500 hover:text-neutral-900">{t.seeAiResponse} →</button>
            </>
          ) : (
            <p className="mt-3 text-sm text-neutral-400">{t.whatAiSaysEmpty}</p>
          )}
        </div>

        <div id="sec-sources" className="scroll-mt-24"><SourceGap src={sourceChecks} t={t} /></div>

        {/* Citations table */}
        {data.citations && data.citations.length > 0 && (
          <div id="sec-citations" ref={citationsRef} className="mb-6 scroll-mt-24 rounded-2xl border border-neutral-150 bg-neutral-50/50 p-6">
            <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{t.citationsTable}</p>
            <table className="mt-4 w-full text-sm">
              <thead>
                <tr className="border-b border-neutral-100">
                  <th className="pb-2 text-left text-xs text-neutral-400">{t.colPrompt}</th>
                  <th className="pb-2 text-center text-xs text-neutral-400">{t.colSV}</th>
                  <th className="pb-2 text-center text-xs text-neutral-400">{t.colModel}</th>
                  <th className="pb-2 text-right text-xs text-neutral-400">{t.colPage}</th>
                </tr>
              </thead>
              <tbody>
                {visibleCitations.map((g, i) => (
                  <tr key={i} className="border-b border-neutral-50 align-top">
                    <td className="max-w-[280px] py-2.5 pr-4 text-xs text-neutral-700">{g.prompt}</td>
                    {/* A dash when Google has no figure or the phrase was too
                        long to ask about. Absent, never zero — zero would claim
                        nobody searches it. */}
                    <td className="py-2.5 text-center text-xs">
                      {(() => {
                        const v = volumeByPrompt.get(g.prompt);
                        if (!v) return <span className="text-neutral-300" title={t.volumeMissing}>—</span>;
                        return (
                          <span className="text-neutral-600" title={v.phrase ? t.volumeDerived : t.volumeTitle}>
                            {v.volume.toLocaleString(lang === "ru" ? "ru-RU" : "en-US")}
                            {v.phrase && (
                              <span className="mt-0.5 block text-[10px] leading-tight text-neutral-400">{v.phrase}</span>
                            )}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="py-2.5 text-center">
                      <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-600">
                        {g.sources[0].gemini_count >= g.sources[0].chatgpt_count ? "Gemini" : "ChatGPT"}
                      </span>
                    </td>
                    <td className="py-2.5 text-right">
                      <div className="flex flex-wrap justify-end gap-x-2 gap-y-1">
                        {g.sources.map((c, j) => (
                          <a key={j} href={c.url} target="_blank" rel="noopener noreferrer" className="text-xs text-neutral-700 hover:text-neutral-900 hover:underline">
                            {c.domain}
                          </a>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {citationGroups.length > 10 && (
              <button onClick={() => setShowAllCitations(!showAllCitations)} className="mt-3 text-xs text-neutral-500 hover:text-neutral-900">
                {showAllCitations ? t.showLess : t.viewAllCitations(citationGroups.length)}
              </button>
            )}
          </div>
        )}

        {/* Recommendations entry point */}
        <button id="sec-recs" onClick={() => setView("recommendations")} className="flex w-full scroll-mt-24 items-center justify-between rounded-2xl border border-neutral-150 bg-neutral-900 p-6 text-left text-white transition-colors hover:bg-neutral-800">
          <div>
            <p className="text-xs font-medium uppercase tracking-widest text-neutral-400">{t.recommendationsTitle}</p>
            <p className="mt-1 text-sm text-neutral-300">{t.recommendationsSub}</p>
          </div>
          <ArrowLeft className="h-5 w-5 rotate-180" />
        </button>
        </main>
      </div>
    </div>
  );
}

// keep this export tree-shakeable-safe; ChevronDown reserved for future expand affordances
void ChevronDown;
