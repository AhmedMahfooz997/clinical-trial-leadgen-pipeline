/**
 * classify-trials.ts — standalone reference implementation of the core pipeline stage.
 *
 * CT.gov fetch -> map to Trial -> Claude classify/score (tool-use) -> scored CSV/JSON.
 * Mirrors the n8n M1+M3 nodes as plain code, to show the logic isn't "no-code magic".
 *
 * Run:  ANTHROPIC_API_KEY=sk-ant-... npx tsx classify-trials.ts --limit 10 --min-score 60
 * Deps: tsx (npx tsx) — no other runtime deps; uses global fetch (Node 18+).
 */

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = "claude-sonnet-4-6";

// ---------- types ----------
interface Trial {
  nct_id: string | null;
  title: string | null;
  brief_summary: string | null;
  phase: string;
  indication: string | null;
  all_conditions: string[];
  sponsor_name: string | null;
  sponsor_type: string;
  overall_status: string | null;
  study_first_post_date: string | null;
  source: string;
}
interface Assessment {
  is_real_trial: boolean;
  phase: string;
  indication: string;
  therapeutic_area: string;
  sponsor_name: string;
  sponsor_type: string;
  icp_fit_score: number;
  is_icp_match: boolean;
  icp_reasoning: string;
  confidence: number;
  personalized_opener: string;
  citations: Record<string, string>;
}

// ---------- CT.gov client (mirrors M1) ----------
const CTGOV = "https://clinicaltrials.gov/api/v2/studies";
const FIELDS = [
  "NCTId", "BriefTitle", "BriefSummary", "Phase", "Condition",
  "LeadSponsorName", "LeadSponsorClass", "OverallStatus", "StudyFirstPostDate", "StartDate",
].join(",");
const CLASS_MAP: Record<string, string> = {
  INDUSTRY: "pharma", NIH: "academic", FED: "academic", OTHER_GOV: "academic",
  NETWORK: "CRO", OTHER: "other", INDIV: "other", AMBIG: "other",
};

async function fetchNewTrials(pageSize = 50): Promise<Trial[]> {
  const p = new URLSearchParams({
    "filter.overallStatus": "NOT_YET_RECRUITING,RECRUITING",
    "query.term": "AREA[StudyType]INTERVENTIONAL",
    sort: "StudyFirstPostDate:desc",
    fields: FIELDS,
    pageSize: String(pageSize),
  });
  const res = await fetch(`${CTGOV}?${p}`, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`CT.gov ${res.status}: ${await res.text()}`);
  const data: any = await res.json();
  return (data.studies ?? []).map(mapStudy);
}

function mapStudy(study: any): Trial {
  const ps = study.protocolSection ?? {};
  const id = ps.identificationModule ?? {};
  const st = ps.statusModule ?? {};
  const sp = ps.sponsorCollaboratorsModule?.leadSponsor ?? {};
  const phases: string[] = ps.designModule?.phases ?? [];
  const conditions: string[] = ps.conditionsModule?.conditions ?? [];
  return {
    nct_id: id.nctId ?? null,
    title: id.briefTitle ?? null,
    brief_summary: ps.descriptionModule?.briefSummary ?? null,
    phase: phases.length ? phases.join("/") : "NA",
    indication: conditions[0] ?? null,
    all_conditions: conditions,
    sponsor_name: sp.name ?? null,
    sponsor_type: CLASS_MAP[sp.class] ?? "other",
    overall_status: st.overallStatus ?? null,
    study_first_post_date: st.studyFirstPostDateStruct?.date ?? null,
    source: "CT.gov",
  };
}

function withinDays(dateStr: string | null, days: number): boolean {
  if (!dateStr) return false;
  return new Date(dateStr + "T00:00:00Z").getTime() >= Date.now() - days * 864e5;
}

// ---------- Claude classifier (mirrors M3) ----------
const SYSTEM_PROMPT = `You are a clinical-trial signal analyst for ClientCo, a US patient-recruitment company that helps pharma/biotech sponsors and CROs fill trials, with a mission of reaching underserved/under-recruited populations (sickle cell, malaria, pediatrics, rare disease).
Score each trial 0-100 for fit as a recruitment-services prospect. Weight: Phase 2/3 highest (recruitment pain + budget); reward hard-to-recruit/underserved indications (rare disease, hematology/sickle cell, oncology, pediatrics, neglected infectious disease, immunology); pharma/biotech/CRO sponsors over academic. Bands: 80-100 strong, 60-79 good, 40-59 marginal, 0-39 poor.
is_real_trial: if source is "CT.gov" the signal is an ALREADY-REGISTERED interventional study — set is_real_trial=true (it is a real trial regardless of how commercially attractive it is; a low ICP fit still means is_real_trial=true). Only set is_real_trial=false for press/news items that are NOT a specific clinical trial: financing/licensing/M&A deals, preclinical or animal work, pipeline or earnings mentions, or conference recaps with no registered/registering study.
is_icp_match: an explicit go/no-go verdict on whether ClientCo should pursue this sponsor at all. Set FALSE for non-viable customers (academic/university, government/NIH/hospital, investigator-initiated, no commercial recruitment budget) and for clearly poor fit (score under 40). Set TRUE only for pharma/biotech/CRO sponsors ClientCo can realistically help. Explain in icp_reasoning.
Use ONLY provided data; never invent facts. Lower confidence below 0.7 when ambiguous or inferred.
VOICE for personalized_opener: write like a real person in clinical trials emailing a busy clin-ops lead. Plain, warm, direct. CRITICAL: never use an em dash or en dash; use a comma, period, or "and". No semicolons. Do not start with "I". Reference THIS trial's phase+indication (+NCT if present) and a recruitment-timing angle, no greeting/signature, under 45 words. Call record_trial_assessment exactly once.`;

const TOOL = {
  name: "record_trial_assessment",
  description: "Record the structured assessment of one clinical-trial signal. Call exactly once.",
  input_schema: {
    type: "object",
    properties: {
      is_real_trial: { type: "boolean" },
      phase: { type: "string" },
      indication: { type: "string" },
      therapeutic_area: { type: "string" },
      sponsor_name: { type: "string" },
      sponsor_type: { type: "string", enum: ["pharma", "biotech", "CRO", "academic", "other"] },
      icp_fit_score: { type: "integer", minimum: 0, maximum: 100 },
      is_icp_match: { type: "boolean", description: "Go/no-go: true only for pharma/biotech/CRO worth pursuing; false for academic/government/non-viable or poor fit." },
      icp_reasoning: { type: "string" },
      confidence: { type: "number", minimum: 0, maximum: 1 },
      personalized_opener: { type: "string" },
      citations: {
        type: "object",
        properties: { phase: { type: "string" }, indication: { type: "string" }, sponsor_name: { type: "string" } },
        required: ["phase", "indication", "sponsor_name"],
      },
    },
    required: ["is_real_trial", "phase", "indication", "therapeutic_area", "sponsor_name",
      "sponsor_type", "icp_fit_score", "is_icp_match", "icp_reasoning", "confidence", "personalized_opener", "citations"],
  },
};

async function classify(trial: Trial): Promise<Assessment> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": ANTHROPIC_API_KEY!,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      tools: [TOOL],
      tool_choice: { type: "tool", name: "record_trial_assessment" },
      messages: [{ role: "user", content: `Assess this trial signal:\n\n${JSON.stringify(trial)}` }],
    }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`);
  const data: any = await res.json();
  const block = (data.content ?? []).find((c: any) => c.type === "tool_use");
  if (!block) throw new Error("No tool_use block in response");
  return block.input as Assessment;
}

// ---------- runner ----------
function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
function toCsv(rows: any[]): string {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  const esc = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}

async function main() {
  if (!ANTHROPIC_API_KEY) { console.error("Set ANTHROPIC_API_KEY."); process.exit(1); }
  const limit = parseInt(arg("limit", "10"), 10);
  const minScore = parseInt(arg("min-score", "0"), 10);

  console.error(`Fetching new CT.gov trials...`);
  const all = await fetchNewTrials(50);
  const recent = all.filter((t) => withinDays(t.study_first_post_date, 7)).slice(0, limit);
  console.error(`Classifying ${recent.length} trials with ${MODEL}...`);

  const rows: any[] = [];
  for (const t of recent) {
    try {
      const a = await classify(t);
      // Mirror the live pipeline gate: only real trials the agent judged an ICP match are emitted.
      if (a.is_real_trial && a.is_icp_match && a.icp_fit_score >= minScore) {
        rows.push({
          nct_id: t.nct_id, sponsor: a.sponsor_name, phase: a.phase, indication: a.indication,
          therapeutic_area: a.therapeutic_area, icp_fit_score: a.icp_fit_score, is_icp_match: a.is_icp_match,
          confidence: a.confidence, opener: a.personalized_opener,
        });
      }
      const tag = !a.is_real_trial ? "(not a trial)" : !a.is_icp_match ? "(not a target)" : "";
      console.error(`  ${t.nct_id}: score=${a.icp_fit_score} conf=${a.confidence} ${tag}`);
    } catch (e: any) {
      console.error(`  ${t.nct_id}: ERROR ${e.message}`);
    }
  }
  rows.sort((x, y) => y.icp_fit_score - x.icp_fit_score);
  console.log(toCsv(rows)); // CSV to stdout; logs to stderr
  console.error(`\nDone. ${rows.length} qualified trials (score >= ${minScore}).`);
}
main().catch((e) => { console.error(e); process.exit(1); });
