/* The rows sent to /audit/add-models and /audit/extend, without the answers.
 *
 * The property under test is narrow and load-bearing: the server decides which
 * prompts a model still owes by asking whether its block has an answer. Strip
 * the text and that test must give the same result it gave before, or the
 * endpoint re-measures prompts that were already paid for.
 *
 * Run with: npx tsx scripts/withoutAnswers.test.ts
 */
import { withoutAnswers, type AuditResult, type ModelMentionInfo } from "../src/Dashboard";
import { MODELS } from "../src/models";

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const block = (over: Partial<ModelMentionInfo> = {}): ModelMentionInfo => ({
  mentioned: false, mentioned_with_link: false, mentioned_without_link: false,
  competitors_found: [], competitors_with_link: [], competitors_without_link: [],
  ...over,
});

const rows: AuditResult[] = [
  {
    prompt: "best AI visibility tools",
    prompt_type: "comparison",
    search_volume: 500,
    chatgpt: block({ mentioned: true, answer: "A long answer. ".repeat(900),
                     competitors_found: ["Profound"] }),
    gemini: block({ answer: "" }),
    claude: block({ answer: "   " }),
    // A stored run may carry `absent`, which the type does not name.
    deepseek: { ...block({ answer: "" }), absent: true } as ModelMentionInfo,
  } as AuditResult,
  {
    prompt: "who tracks brand mentions in ChatGPT",
    chatgpt: block({ mentioned: true, answer: "short" }),
    gemini: block({ answer: "also short" }),
  } as AuditResult,
];

const before = JSON.stringify(rows);
const out = withoutAnswers(rows);

console.log("1. The emptiness test the server runs is unchanged");
const answered = (r: AuditResult, k: string) =>
  (((r as unknown as Record<string, ModelMentionInfo | undefined>)[k]?.answer) || "").trim() !== "";
for (const { key } of MODELS) {
  for (let i = 0; i < rows.length; i++) {
    check(`${key}[${i}] same verdict`,
          answered(rows[i], key) === answered(out[i], key),
          `${answered(rows[i], key)} -> ${answered(out[i], key)}`);
  }
}

console.log("2. A whitespace-only answer still counts as no answer");
check("claude was blank, stays blank",
      !answered(out[0], "claude"));

console.log("3. Everything the scoring reads survives");
const keep: (keyof ModelMentionInfo)[] = ["mentioned", "mentioned_with_link",
  "mentioned_without_link", "competitors_found", "competitors_with_link",
  "competitors_without_link"];
const src = rows[0].chatgpt as ModelMentionInfo;
const dst = out[0].chatgpt as ModelMentionInfo;
for (const f of keep) {
  check(`chatgpt.${f} kept`, JSON.stringify(src[f]) === JSON.stringify(dst[f]));
}
check("absent kept",
      (out[0] as unknown as Record<string, Record<string, unknown>>).deepseek.absent === true);
check("row fields kept", out[0].prompt === rows[0].prompt
      && out[0].prompt_type === rows[0].prompt_type
      && out[0].search_volume === rows[0].search_volume);

console.log("4. A model the row never carried is not invented");
check("no perplexity key added", !("perplexity" in (out[1] as object)));

console.log("5. The caller's rows are not mutated");
check("input untouched", JSON.stringify(rows) === before);

console.log("6. The payload actually shrinks");
const big = JSON.stringify(rows).length, small = JSON.stringify(out).length;
check(`${big} -> ${small} bytes`, small < big / 10, `only ${(big / small).toFixed(1)}x`);

console.log();
console.log(failures ? `FAILED: ${failures}` : "all checks passed");
if (failures) throw new Error(`${failures} check(s) failed`);
