#!/usr/bin/env node
/**
 * Foreman OS — unattended standing-instruction check
 * ----------------------------------------------------
 * Runs on a GitHub Actions schedule, in YOUR OWN repo, using YOUR OWN
 * Cloudflare Worker as the only thing it talks to besides the Hugging Face
 * model files (downloaded once per run, from the public, free model hub —
 * no account, no API key, same model Foreman uses on-device in the browser).
 *
 * For each department that currently has standing instructions, this:
 *   1. Reads that department's standing instructions + a small snapshot of
 *      the business data (both pushed earlier by your Foreman tab via the
 *      "Sync standing instructions now" button).
 *   2. Asks the model to check the data against the instructions ONLY —
 *      not to invent anything, not to take any action, and to say plainly
 *      when nothing applies right now.
 *   3. Writes the result back to the same Worker, where your Foreman tab
 *      will pick it up next time it's open.
 *
 * It never writes to your business data directly — only to the small,
 * isolated Worker/KV store you deployed in Step 1 of the README. Nothing
 * here is shared with, or reachable by, anyone else's Foreman copy.
 */

const WORKER_URL = (process.env.FOREMAN_WORKER_URL || "").replace(/\/+$/, "");
const SECRET = process.env.FOREMAN_SECRET || "";
// The same model Foreman's on-device AI uses by default in the browser
// ("Better" in Data & Backup). Its "thinking" step is switched off, as in the app.
const MODEL_ID = process.env.FOREMAN_MODEL_ID || "onnx-community/Qwen3-0.6B-ONNX";
const NO_THINK = /qwen3/i.test(MODEL_ID);

function fail(msg) {
  console.error("[foreman-automation] " + msg);
  process.exit(1);
}

if (!WORKER_URL) fail("FOREMAN_WORKER_URL secret is not set on this repo.");
if (!SECRET) fail("FOREMAN_SECRET secret is not set on this repo.");

async function workerFetch(path, method, body) {
  const res = await fetch(WORKER_URL + path, {
    method,
    headers: Object.assign(
      { "X-Foreman-Secret": SECRET },
      body ? { "content-type": "application/json" } : {}
    ),
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    throw new Error(`${method} ${path} -> HTTP ${res.status}`);
  }
  return res.json();
}

// Same finding → same id, so a note the owner already dismissed in Foreman
// isn't shown again just because the schedule ran again.
function stableId(text) {
  let h = 2166136261;
  for (const ch of text) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

// ---- Checks done in code ------------------------------------------------
// The common standing instructions (overdue invoices, low stock, follow-ups,
// expiring documents, recurring billing, stalled deals, overdue tasks) are
// checked here with plain date arithmetic on the day the schedule runs, so
// the note is exact and never depends on the model reading dates right.
// Only an instruction none of these match is handed to the model.

function todayIn(timeZone) {
  try { return new Date().toLocaleDateString("en-CA", { timeZone: timeZone || "UTC" }); }
  catch { return new Date().toISOString().slice(0, 10); }
}
function daysBetween(fromDay, toDay) {
  return Math.round((Date.parse(toDay + "T00:00:00Z") - Date.parse(fromDay + "T00:00:00Z")) / 86400000);
}
const money = (n) => "$" + Number(n || 0).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const CHECKS = [
  { id: "invoices", match: /invoice|overdue|unpaid|owe|past due|late pay|outstanding|collect/i,
    amounts: true,
    // balance is what's still owed after any part payments (older synced records only have total)
    find: (r, today, n, over) => (r.invoices || []).map((i) => ({ ...i, owed: i.balance ?? i.total }))
      .filter((i) => i.status === "Sent" && i.dueDate && i.owed > 0 && daysBetween(i.dueDate, today) > (n || 0) && i.owed > (over ?? -1))
      .map((i) => `Invoice ${i.number} for ${i.customer} (${i.owed < i.total ? `${money(i.owed)} of ${money(i.total)} still owed` : money(i.total)}) was due ${i.dueDate}, ${plural(daysBetween(i.dueDate, today), "day", "days")} ago, and is still unpaid.`) },
  { id: "recurring", match: /recurring|subscription|retainer|billing|bill (my|our|the)? ?(regular|recurring|monthly)/i,
    amounts: true,
    find: (r, today, n, over) => (r.recurring || []).filter((x) => daysBetween(today, x.nextDate) <= (n ?? 7) && x.amount > (over ?? -1))
      .map((x) => daysBetween(today, x.nextDate) < 0
        ? `Recurring billing for ${x.customer} (${money(x.amount)}) was due ${x.nextDate} and hasn't been billed.`
        : `Recurring billing for ${x.customer} (${money(x.amount)}) is due ${x.nextDate}.`) },
  { id: "inventory", match: /stock|reorder|inventory|run(ning)? (low|out)|supplies/i,
    find: (r) => (r.inventory || []).filter((i) => i.quantity <= i.reorderAt)
      .map((i) => `${i.name} is down to ${i.quantity} (reorder point ${i.reorderAt}).`) },
  { id: "customers", match: /follow[- ]?up|check[- ]?in|get back to|haven't (heard|talked)/i,
    find: (r, today, n) => (r.customers || []).filter((c) => daysBetween(c.followUp, today) >= (n || 0))
      .map((c) => c.followUp < today ? `Follow-up with ${c.name} was due ${c.followUp}.` : `Follow-up with ${c.name} is due today.`) },
  { id: "documents", match: /document|expir|licen[cs]e|insurance|permit|certif|renew/i,
    find: (r, today, n) => (r.documents || []).filter((d) => daysBetween(today, d.expiry) <= (n ?? 30))
      .map((d) => daysBetween(today, d.expiry) < 0 ? `${d.name} expired on ${d.expiry}.` : `${d.name} expires on ${d.expiry}, in ${plural(daysBetween(today, d.expiry), "day", "days")}.`) },
  { id: "deals", match: /deal|stall|pipeline|lead|prospect|quote/i,
    amounts: true,
    // With an amount and no day limit ("flag deals over $500") it lists every
    // open deal over that amount; otherwise it looks for stalled deals.
    find: (r, today, n, over) => over !== undefined && n === undefined
      ? (r.deals || []).filter((d) => d.value > over)
          .map((d) => `${d.name} (${money(d.value)}) is open in ${d.stage} and is over ${money(over)}.`)
      : (r.deals || []).filter((d) => d.stageChangedAt && daysBetween(d.stageChangedAt, today) >= (n ?? 14) && d.value > (over ?? -1))
          .map((d) => `${d.name} (${money(d.value)}) has sat in ${d.stage} for ${plural(daysBetween(d.stageChangedAt, today), "day", "days")}.`) },
  { id: "month", match: /expens|spend|profit|loss|losing|revenue|income|sales goal|revenue goal|target/i,
    find: (r, today, n, over, instr) => {
      const m = r.month;
      if (!m || m.month !== today.slice(0, 7)) return [];   // no figures for this month yet
      const out = [];
      const askLoss = /expens|spend|profit|loss|losing/i.test(instr);
      const askGoal = /goal|target/i.test(instr);
      if ((askLoss || !askGoal) && m.expense > m.income) out.push(`This month's expenses (${money(m.expense)}) are higher than its revenue (${money(m.income)}), a loss of ${money(m.expense - m.income)} so far.`);
      if ((askGoal || !askLoss) && m.goalRevenue > 0 && m.income < m.goalRevenue) out.push(`This month's revenue (${money(m.income)}) is below your monthly goal of ${money(m.goalRevenue)}.`);
      return out;
    } },
  { id: "tasks", match: /\btask|to-?do|overdue (job|work)/i,
    find: (r, today, n) => (r.tasks || []).filter((t) => daysBetween(t.due, today) > (n || 0))
      .map((t) => `Task "${t.title}" was due ${t.due}.`) },
];

// Returns { lines, unmatched }: exact findings for the instructions a check
// covers, and the instructions no check covers (left for the model).
function checkInCode(instructions, records, today) {
  const lines = [];
  const unmatched = [];
  for (const instr of instructions) {
    // "30 days" sets the check's limit. Any other number or amount ("over
    // $500", "more than 10 units") is a condition these checks don't know,
    // so that instruction goes to the model instead.
    const dayRe = /(\d+)\s*\+?\s*days?\b/i;
    const overRe = /(?:over|more than|above|greater than|bigger than|at least|exceeding|>=?)\s*\$\s?([\d,]+(?:\.\d+)?)/i;
    const dayMatch = instr.match(dayRe);
    const overMatch = instr.match(overRe);
    const days = dayMatch ? Number(dayMatch[1]) : undefined;
    const over = overMatch ? Number(overMatch[1].replace(/,/g, "")) - (/at least|>=/i.test(overMatch[0]) ? 0.001 : 0) : undefined;
    const otherNumbers = instr.replace(new RegExp(dayRe, "gi"), "").replace(new RegExp(overRe, "gi"), "").match(/[$€£]|\d/);
    let hits = records && !otherNumbers ? CHECKS.filter((c) => c.match.test(instr)) : [];
    if (over !== undefined) hits = hits.filter((c) => c.amounts);
    if (!hits.length) { unmatched.push(instr); continue; }
    for (const c of hits) for (const line of c.find(records, today, days, over, instr)) if (!lines.includes(line)) lines.push(line);
  }
  return { lines, unmatched };
}

function buildCheckPrompt(dept) {
  return [
    `You are ${dept.botName}, the ${dept.label} department assistant for this small business.`,
    `Nobody is asking you a question right now — this is a scheduled, unattended check-in.`,
    `Look at the business data below strictly in light of your standing instructions. Report ONLY what your standing instructions tell you to watch for.`,
    `If nothing in the data triggers any standing instruction right now, respond with exactly: Nothing to flag right now.`,
    `Do not invent any data not shown below. Do not claim to have taken any action — you only produce a note for the owner to review.`,
    ``,
    `BUSINESS DATA:`,
    dept.businessContext,
    ``,
    `YOUR STANDING INSTRUCTIONS:`,
    dept.instructions.map((i) => `- ${i}`).join("\n"),
    ``,
    `Respond in under 80 words.`,
  ].join("\n");
}

async function main() {
  console.log("[foreman-automation] Reading synced standing instructions...");
  const sync = await workerFetch("/sync", "GET");
  const deptIds = Object.keys(sync.departments || {});

  if (!deptIds.length) {
    console.log("[foreman-automation] Nothing synced yet (no standing instructions, or 'Sync now' hasn't been clicked). Nothing to do.");
    return;
  }

  // FOREMAN_TODAY (YYYY-MM-DD) is only for the tests, to run "on" another day.
  const today = /^\d{4}-\d{2}-\d{2}$/.test(process.env.FOREMAN_TODAY || "") ? process.env.FOREMAN_TODAY : todayIn(sync.timeZone);
  const resultsPayload = { generatedAt: new Date().toISOString(), departments: {} };
  let pipe = null;
  async function loadModel() {
    if (pipe) return pipe;
    console.log(`[foreman-automation] Loading the free on-device model (${MODEL_ID})... this can take a minute on first run.`);
    const { pipeline } = await import("@huggingface/transformers");
    pipe = await pipeline("text-generation", MODEL_ID, { dtype: "q8" });
    return pipe;
  }

  for (const deptId of deptIds) {
    const dept = sync.departments[deptId];
    if (!dept.instructions || !dept.instructions.length) continue;
    console.log(`[foreman-automation] Checking ${dept.label} (${dept.botName})...`);
    const { lines, unmatched } = checkInCode(dept.instructions, sync.records, today);
    const parts = [];
    if (lines.length) parts.push(lines.join("\n"));
    if (unmatched.length) {
      const modelText = await askModel(await loadModel(), { ...dept, instructions: unmatched });
      if (!/^nothing to flag/i.test(modelText) || !lines.length) parts.push(modelText);
    }
    const text = parts.join("\n") || "Nothing to flag right now.";
    console.log(`[foreman-automation]   -> ${text.slice(0, 100)}${text.length > 100 ? "..." : ""}`);
    resultsPayload.departments[deptId] = [
      {
        id: `${deptId}-${stableId(text)}`,
        text,
        generatedAt: new Date().toISOString(),
      },
    ];
  }

  await workerFetch("/results", "PUT", resultsPayload);
  console.log("[foreman-automation] Done — results written back for your Foreman tab to pick up.");
}

async function askModel(pipe, dept) {
    const prompt = buildCheckPrompt(dept);
    const messages = [
      { role: "system", content: "You are a careful assistant for a small business. Use only the data given. Be brief and specific." },
      { role: "user", content: prompt },
    ];
    let input = messages;
    if (NO_THINK && pipe.tokenizer) {
      input = pipe.tokenizer.apply_chat_template(messages, { add_generation_prompt: true, tokenize: false, enable_thinking: false });
      if (!/<\/think>\s*$/.test(input)) input += "<think>\n\n</think>\n\n";
    }
    const out = await pipe(input, { max_new_tokens: 140, do_sample: false, return_full_text: false });
    const gen = out && out[0] && out[0].generated_text;
    let text = "";
    if (Array.isArray(gen)) {
      const last = gen[gen.length - 1];
      text = last && typeof last.content === "string" ? last.content.trim() : String(gen).trim();
    } else {
      text = String(gen || "").trim();
    }
    // Never pass on a stray thinking block.
    text = text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<\/?think>/g, "").trim();
    // A "nothing to flag" answer is the whole answer; drop any data it echoed after it.
    if (/^nothing to flag/i.test(text)) return "Nothing to flag right now.";
    // A small model sometimes copies the data back instead of answering.
    // Rather than pass that on, say plainly that this rule needs a person.
    const norm = (x) => x.replace(/^[-*•\s]+/, "").replace(/\s+/g, " ").trim().toLowerCase();
    const context = norm(dept.businessContext || "");
    const lines = text.split(/\n+/).map(norm).filter(Boolean);
    const copied = lines.filter((l) => l.length > 12 && context.includes(l.slice(0, 40))).length;
    if (!text || lines.length > 4 || copied >= 2) {
      return `I couldn't check this one reliably on my own: "${dept.instructions.join('"; "')}". Ask me about it next time you open Foreman.`;
    }
    return text;
}

main().catch((e) => fail(e && e.message ? e.message : String(e)));
