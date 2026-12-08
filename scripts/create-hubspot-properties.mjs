// Creates the 10 custom properties for the clinical-trial lead-gen POC.
// Idempotent: skips properties that already exist (409).
// Usage (PowerShell):  $env:HUBSPOT_TOKEN="pat-..."; node create-hubspot-properties.mjs
// Usage (bash):        HUBSPOT_TOKEN=pat-... node create-hubspot-properties.mjs

const TOKEN = process.env.HUBSPOT_TOKEN;
if (!TOKEN) { console.error("Set HUBSPOT_TOKEN env var first."); process.exit(1); }

const BASE = "https://api.hubapi.com";

// Company-level = the sponsor + the trial that triggered the signal.
const companyProps = [
  { name: "trial_nct_id",          label: "Trial NCT ID",            type: "string", fieldType: "text" },
  { name: "trial_phase",           label: "Trial Phase",             type: "string", fieldType: "text" },
  { name: "trial_indication",      label: "Trial Indication",        type: "string", fieldType: "text" },
  { name: "trial_status",          label: "Trial Status",            type: "string", fieldType: "text" },
  { name: "icp_fit_score",         label: "ICP Fit Score",           type: "number", fieldType: "number" },
  { name: "classification_confidence", label: "Classification Confidence", type: "number", fieldType: "number" },
  { name: "signal_source",         label: "Signal Source",           type: "string", fieldType: "text" },
];

// Contact-level = the persona + outreach state + the BDR feedback loop (bonus).
const contactProps = [
  { name: "agent_opener",          label: "Agent Personalized Opener", type: "string", fieldType: "textarea" },
  {
    name: "outreach_status", label: "Outreach Status", type: "enumeration", fieldType: "select",
    options: ["awaiting_approval", "approved", "sent", "replied", "unsubscribed", "rejected"]
      .map((v, i) => ({ label: v, value: v, displayOrder: i })),
  },
  { name: "agent_classification_override", label: "Agent Classification Override (BDR)", type: "string", fieldType: "textarea" },
  {
    name: "override_captured", label: "Override Captured (feedback loop)", type: "enumeration", fieldType: "booleancheckbox",
    options: [{ label: "true", value: "true", displayOrder: 0 }, { label: "false", value: "false", displayOrder: 1 }],
  },
];

const groupFor = (objectType) => (objectType === "companies" ? "companyinformation" : "contactinformation");

async function createProp(objectType, p) {
  const body = {
    name: p.name, label: p.label, type: p.type, fieldType: p.fieldType,
    groupName: groupFor(objectType),
    ...(p.options ? { options: p.options } : {}),
  };
  const res = await fetch(`${BASE}/crm/v3/properties/${objectType}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.ok) { console.log(`  ✓ created ${objectType}.${p.name}`); return; }
  const txt = await res.text();
  if (res.status === 409 || /already exists|PROPERTY_ALREADY_EXISTS/i.test(txt)) {
    console.log(`  • exists  ${objectType}.${p.name} (skipped)`); return;
  }
  console.error(`  ✗ FAILED ${objectType}.${p.name}: ${res.status} ${txt}`);
}

async function main() {
  console.log("Creating company properties...");
  for (const p of companyProps) await createProp("companies", p);
  console.log("Creating contact properties...");
  for (const p of contactProps) await createProp("contacts", p);
  console.log("Done.");
}
main().catch((e) => { console.error(e); process.exit(1); });
