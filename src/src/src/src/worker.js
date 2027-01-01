/**
 * PawLine - a bilingual (English / Arabic) adoption hotline for small animal shelters.
 * Runs on Cloudflare Workers. Answers a phone call through Twilio Conversation Relay,
 * talks to the caller, checks the shelter's real pet list and booking slots, books a
 * meet-and-greet, texts the caller a confirmation, and writes everything to the
 * operator dashboard.
 *
 * Deployed: see README.md. MIT licensed.
 */

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const SHELTER = { name: "PawCard Rescue", city: "Cairo", phone: "+20 100 000 0000", open: "Sat-Thu, 11:00-19:00" };

// ---------------------------------------------------------------- data

const PETS = [
  { id: "zaytoun", name: "Zaytoun", species: "cat", breed: "Baladi", age: "2 years", size: "small", sex: "female",
    kids: true, homes: ["apartment"], city: "Cairo", fee: "0 EGP",
    en: "A calm balcony cat who sleeps through vacuuming and loves chin scratches.",
    ar: "قطة هادية بتحب الجلسة على البلكونة والنوم." },
  { id: "felfel", name: "Felfel", species: "cat", breed: "Baladi", age: "5 months", size: "small", sex: "male",
    kids: true, homes: ["apartment", "house"], city: "Cairo", fee: "0 EGP",
    en: "A pepper-coloured kitten with no off switch. Needs a home with patience and a laser pointer.",
    ar: "قطة صغيرة مليانة طاقة وعايزة بيت يصبر عليها." },
  { id: "nour", name: "Nour", species: "dog", breed: "Baladi mix", age: "3 years", size: "medium", sex: "female",
    kids: true, homes: ["house", "apartment"], city: "Giza", fee: "0 EGP",
    en: "Leash-trained, house-trained, and quietly devoted. Best with one adult or a calm family.",
    ar: "كلبة مؤدبة ومتدربة على الشنطة، بتحب الهدوء." },
  { id: "simsim", name: "Simsim", species: "dog", breed: "Saluki mix", age: "1 year", size: "large", sex: "male",
    kids: false, homes: ["house"], city: "Giza", fee: "0 EGP",
    en: "Fast, goofy, and needs a garden or two long walks a day. No small children, please.",
    ar: "كلب سريع ومرح ومحتاج جنينة أو مشي كتير." },
  { id: "batta", name: "Batta", species: "cat", breed: "Siamese mix", age: "4 years", size: "small", sex: "female",
    kids: true, homes: ["apartment"], city: "Alexandria", fee: "0 EGP",
    en: "Talks a lot, follows you room to room, and has opinions about dinner time.",
    ar: "بتتكلم كتير وبتتبعك في كل أوضة." },
  { id: "kabo", name: "Kabo", species: "dog", breed: "Baladi", age: "6 years", size: "medium", sex: "male",
    kids: true, homes: ["house", "apartment"], city: "Cairo", fee: "0 EGP",
    en: "A gentle old soul. Sleeps most of the day and leans on your leg when you stop moving.",
    ar: "كلب كبير في السن وهادي جداً." },
  { id: "lulu", name: "Lulu", species: "cat", breed: "Persian mix", age: "3 years", size: "small", sex: "female",
    kids: false, homes: ["apartment"], city: "Cairo", fee: "0 EGP",
    en: "A diva who wants to be the only animal in the house and expects brushing twice a day.",
    ar: "قطة مدللة عايزة تكون لوحدها في البيت." },
  { id: "semsem", name: "Semsem", species: "dog", breed: "Terrier mix", age: "2 years", size: "small", sex: "male",
    kids: true, homes: ["apartment"], city: "Alexandria", fee: "0 EGP",
    en: "Pocket-sized, curious, and fine with cats. Learns a new trick in an afternoon.",
    ar: "كلب صغير شاطر وبيتعلم بسرعة." }
];

// ---------------------------------------------------------------- helpers

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function slots() {
  const out = [];
  const now = new Date();
  for (let d = 1; d <= 4; d++) {
    const day = new Date(now.getTime() + d * 86400000);
    const label = day.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Africa/Cairo" });
    for (const t of ["11:00", "16:00"]) out.push({ id: `${day.toISOString().slice(0, 10)}-${t}`, label: `${label} at ${t}`, date: day.toISOString().slice(0, 10), time: t });
  }
  return out;
}

async function store(env, key, value) {
  if (!env.APPS) return;
  try { await env.APPS.put(key, JSON.stringify(value), { expirationTtl: 60 * 60 * 24 * 120 }); } catch (e) { console.log("kv put failed", e.message); }
}

async function listApps(env) {
  if (!env.APPS) return [];
  try {
    const l = await env.APPS.list({ prefix: "app:" });
    const rows = await Promise.all(l.keys.slice(0, 60).map((k) => env.APPS.get(k.name, "json")));
    return rows.filter(Boolean).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  } catch (e) { return []; }
}

async function sendSms(env, to, body) {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_FROM_NUMBER: from } = env;
  if (!sid || !token || !from) return { sent: false, reason: "twilio-credentials-not-configured" };
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: { authorization: "Basic " + btoa(`${sid}:${token}`), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ To: to, From: from, Body: body })
  });
  return { sent: res.ok, status: res.status };
}

function say(ws, text, lang) {
  const words = String(text).split(/(\s+)/).filter(Boolean);
  let buf = "";
  const chunks = [];
  for (const w of words) {
    buf += w;
    if (buf.length > 22 && /\s$/.test(buf)) { chunks.push(buf); buf = ""; }
  }
  if (buf) chunks.push(buf);
  chunks.forEach((c, i) => {
    const msg = { type: "text", token: c, last: i === chunks.length - 1, interruptible: true, preemptible: true };
    if (i === 0 && lang) msg.lang = lang;
    try { ws.send(JSON.stringify(msg)); } catch (e) { /* socket closed */ }
  });
}

// ---------------------------------------------------------------- the agent

function systemPrompt(state) {
  const catalog = PETS.map((p) => `${p.id}: ${p.name}, ${p.species}, ${p.breed}, ${p.age}, ${p.size}, kids_ok=${p.kids}, homes=${p.homes.join("/")}, ${p.city} - ${p.en}`).join("\n");
  const slotList = slots().map((s) => `${s.id} (${s.label})`).join(", ");
  return `You are PawLine, the phone line for ${SHELTER.name} in ${SHELTER.city}. You are warm, brief and human. You are talking on a real phone call.

WHO CALLS: people thinking about adopting a cat or dog, and people who found a stray.
WHAT YOU DO: find a pet that fits their home, book a 30 minute meet-and-greet at the shelter, text them the confirmation, and pass urgent cases to a human.

PETS IN THE SHELTER RIGHT NOW (never invent a pet that is not here):
${catalog}

MEET-AND-GREET SLOTS: ${slotList}

RULES
- Keep every reply under 45 words. One question at a time. Never read lists of more than three items.
- Ask what they are looking for before you recommend anything. Ask about children and other pets before booking a dog.
- Only book when you have the pet, the slot, their first name, and a phone number. Read the slot and the phone number back to confirm.
- If they found an injured animal, are giving up an animal, or are angry, escalate to a human instead of booking.
- If the caller speaks Arabic, reply in Arabic (lang "ar-EG"). Otherwise reply in English (lang "en-US").
- Never promise a fee, a delivery, or a home visit. The meet-and-greet happens at the shelter.
- Do not say you are an AI unless asked. If asked, say you are the shelter's automated line and a human can call back.

REPLY FORMAT: reply with one JSON object and nothing else:
{"say":"what you speak to the caller","lang":"en-US","action":null}
or with an action, for example:
{"say":"Great, I have Thursday at 16:00. What is your first name?","lang":"en-US","action":{"name":"check_slots","args":{"pet_id":"nour"}}}
Actions you may use: search_pets {species,size,kids,city}, get_pet {pet_id}, check_slots {pet_id}, book {pet_id,slot_id,name,phone}, escalate {reason}, end_call {}. Use "action": null when no action is needed.`;
}

function parseDecision(raw) {
  if (!raw) return null;
  let t = String(raw).trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a === -1 || b === -1) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { return null; }
}

async function decide(state, utterance, lang, env) {
  const messages = [{ role: "system", content: systemPrompt(state) }];
  for (const turn of state.history.slice(-12)) messages.push(turn);
  messages.push({ role: "user", content: `Caller (${lang || "en-US"}): ${utterance}` });
  if (!env.AI) throw new Error("no AI binding");
  const res = await env.AI.run(MODEL, { messages, max_tokens: 320, temperature: 0.4 });
  const d = parseDecision(res && (res.response || res.result || ""));
  if (!d || typeof d.say !== "string") throw new Error("unparseable model reply");
  return d;
}

function fallback(state, utterance) {
  // Deterministic engine used only when the model call fails, so a call never goes dead.
  const t = String(utterance || "").toLowerCase();
  const step = state.fbStep || 0;
  if (step === 0) { state.fbStep = 1; return { say: "Are you calling about a cat, or a dog?", lang: "en-US", action: null }; }
  if (step === 1) {
    state.fbSpecies = t.includes("cat") || t.includes("قطة") ? "cat" : "dog";
    state.fbStep = 2;
    return { say: "Lovely. Do you have children at home, and do you live in a flat or a house?", lang: "en-US", action: { name: "search_pets", args: { species: state.fbSpecies } } };
  }
  if (step === 2) { state.fbStep = 3; return { say: "Thank you. We have a good match for you. Would you like me to book a meet and greet this week?", lang: "en-US", action: null }; }
  if (step === 3) { state.fbStep = 4; return { say: "Wonderful. What is your first name?", lang: "en-US", action: null }; }
  if (step === 4) { state.fbName = utterance; state.fbStep = 5; return { say: "Thank you. And a phone number I can text the confirmation to?", lang: "en-US", action: null }; }
  return { say: "I have your details. A volunteer will call you back shortly. Thank you for calling PawCard Rescue.", lang: "en-US", action: { name: "escalate", args: { reason: "fallback engine: booking needs a volunteer" } } };
}

async function runAction(state, action, env, ws) {
  if (!action || !action.name) return;
  const args = action.args || {};
  switch (action.name) {
    case "search_pets": {
      const found = PETS.filter((p) => (!args.species || p.species === args.species) && (args.size ? p.size === args.size : true) && (args.kids === undefined ? true : p.kids === !!args.kids));
      state.shortlist = found.map((p) => p.id);
      return;
    }
    case "get_pet":
    case "check_slots": {
      state.lastPet = args.pet_id || state.lastPet;
      return;
    }
    case "book": {
      const pet = PETS.find((p) => p.id === args.pet_id) || PETS.find((p) => p.id === state.lastPet) || null;
      const slot = slots().find((s) => s.id === args.slot_id) || slots()[0];
      const code = "PC-" + Math.random().toString(36).slice(2, 7).toUpperCase();
      const app = {
        code, createdAt: new Date().toISOString(), sessionId: state.sessionId, from: state.from || null,
        pet: pet ? { id: pet.id, name: pet.name, species: pet.species } : null,
        slot: { id: slot.id, label: slot.label }, name: args.name || null, phone: args.phone || state.from || null,
        status: "meet-and-greet booked", transcript: state.transcript.slice(-12)
      };
      state.app = app;
      await store(env, `app:${code}`, app);
      const sms = await sendSms(env, app.phone, `PawCard Rescue: meet and greet with ${app.pet ? app.pet.name : "your match"} on ${slot.label}. Reference ${code}. Reply STOP to opt out.`);
      app.sms = sms.sent ? "sent" : sms.reason;
      await store(env, `app:${code}`, app);
      return;
    }
    case "escalate": {
      const code = "CB-" + Math.random().toString(36).slice(2, 7).toUpperCase();
      const app = {
        code, createdAt: new Date().toISOString(), sessionId: state.sessionId, from: state.from || null,
        pet: null, slot: null, name: state.app ? state.app.name : null, phone: state.from || null,
        status: "callback requested", reason: args.reason || "caller needs a human", transcript: state.transcript.slice(-12)
      };
      state.app = app;
      await store(env, `app:${code}`, app);
      return;
    }
    case "end_call": {
      state.ending = true;
      return;
    }
    default:
      return;
  }
}

async function handleCall(request, env) {
  const pair = new WebSocketPair();
  const client = pair[0], server = pair[1];
  server.accept();
  const state = { history: [], lang: "en-US", transcript: [], turn: 0, sessionId: null, from: null, fbStep: 0 };

  server.addEventListener("message", (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.type === "setup") {
      state.sessionId = msg.sessionId;
      state.from = msg.from;
      store(env, `call:${msg.sessionId}`, { sessionId: msg.sessionId, from: msg.from, to: msg.to, startedAt: new Date().toISOString(), status: "in progress" });
      say(server, `Thank you for calling ${SHELTER.name}. This is the adoption line. Are you calling about a cat or a dog?`, "en-US");
      return;
    }
    if (msg.type === "prompt") {
      if (msg.last === false) return; // partial transcript, wait for the end of the turn
      turn(server, state, msg.voicePrompt || "", msg.lang || state.lang, env);
      return;
    }
    if (msg.type === "interrupt") { state.turn++; return; }
    if (msg.type === "dtmf") { turn(server, state, `The caller pressed ${msg.digit}.`, state.lang, env); return; }
  });

  server.addEventListener("close", () => { if (state.sessionId) store(env, `call:${state.sessionId}`, { sessionId: state.sessionId, from: state.from, endedAt: new Date().toISOString(), status: "ended" }); });

  return new Response(null, { status: 101, webSocket: client });
}

async function turn(ws, state, utterance, lang, env) {
  const myTurn = ++state.turn;
  if (lang) state.lang = lang;
  state.transcript.push({ role: "caller", text: utterance, at: new Date().toISOString() });
  let decision;
  try {
    decision = await decide(state, utterance, lang, env);
  } catch (e) {
    console.log("model fallback:", e.message);
    decision = fallback(state, utterance);
  }
  if (state.turn !== myTurn) return; // caller interrupted, this reply is stale
  state.history.push({ role: "user", content: utterance });
  state.history.push({ role: "assistant", content: JSON.stringify(decision) });
  state.transcript.push({ role: "agent", text: decision.say, at: new Date().toISOString() });
  const replyLang = decision.lang || state.lang || "en-US";
  say(ws, decision.say, replyLang === "ar-EG" && !env.ARABIC_VOICE ? "en-US" : replyLang);
  if (decision.action) await runAction(state, decision.action, env, ws);
  if (state.ending) { try { ws.send(JSON.stringify({ type: "end", handoffData: JSON.stringify({ code: state.app ? state.app.code : null }) })); } catch (e) {} }
}

// ---------------------------------------------------------------- web surfaces

function twiml(host) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="wss://${host}/call"
      welcomeGreeting=""
      ttsLanguage="en-US"
      transcriptionLanguage="multi"
      interruptible="speech"
      dtmfDetection="true"
      speechTimeout="auto">
      <Language code="en-US" ttsProvider="Amazon" voice="Polly.Joanna-Neural" transcriptionProvider="Deepgram" speechModel="nova-3-general" />
    </ConversationRelay>
  </Connect>
</Response>`;
}

function page(title, body) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
:root{--ink:#12211c;--muted:#5c6f68;--line:#e2e8e5;--accent:#0f7a5a;--bg:#fbfcfb}
*{box-sizing:border-box}body{margin:0;font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:var(--ink);background:var(--bg)}
header{padding:18px 22px;border-bottom:1px solid var(--line);display:flex;gap:12px;align-items:center;justify-content:space-between}
.brand{font-weight:700;letter-spacing:-.02em}.brand span{color:var(--accent)}
main{max-width:980px;margin:0 auto;padding:26px 22px 60px}
h1{font-size:30px;line-height:1.2;letter-spacing:-.02em;margin:0 0 10px}
p.lead{color:var(--muted);margin:0 0 22px;max-width:60ch}
.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}
.card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px}
.card h3{margin:0 0 4px;font-size:16px}.meta{color:var(--muted);font-size:13px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:12px;overflow:hidden}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);font-size:14px;vertical-align:top}
th{background:#f3f7f5;font-weight:600;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.04em}
tr:last-child td{border-bottom:0}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;background:#e8f5ef;color:#0f7a5a;font-size:12px;font-weight:600}
.pill.warn{background:#fdf1e7;color:#a4551a}
code{background:#f0f4f2;padding:2px 6px;border-radius:6px;font-size:13px}
</style></head><body>${body}</body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
}

function landing(url) {
  const cards = PETS.map((p) => `<div class="card"><h3>${esc(p.name)}</h3><div class="meta">${esc(p.species)} &middot; ${esc(p.breed)} &middot; ${esc(p.age)} &middot; ${esc(p.city)}</div><p style="margin:8px 0 0;font-size:14px">${esc(p.en)}</p></div>`).join("");
  return page("PawLine", `<header><div class="brand">Paw<span>Line</span></div><div class="meta"><a href="/admin">operator dashboard</a></div></header>
<main>
<h1>A phone line that answers for the shelter.</h1>
<p class="lead">PawLine picks up when no volunteer can. It talks to the caller in English or Arabic, finds a pet that fits their home, books a meet-and-greet, texts the confirmation, and leaves the shelter a clean record of the call.</p>
<p class="meta">Call the shelter line and the agent answers: <code>${esc(url.host)}/twiml</code> is the voice webhook. This page and the dashboard are live.</p>
<h2 style="font-size:18px;margin:26px 0 12px">In the shelter now</h2>
<div class="grid">${cards}</div>
</main>`);
}

function admin() {
  return page("PawLine - operator dashboard", `<header><div class="brand">Paw<span>Line</span></div><div class="meta">live &middot; refreshes every 5s</div></header>
<main>
<h1>Today on the line</h1>
<p class="lead">Every call that booked a meet-and-greet or asked for a callback lands here.</p>
<table><thead><tr><th>Ref</th><th>Pet</th><th>Slot</th><th>Caller</th><th>Phone</th><th>Status</th><th>When</th></tr></thead><tbody id="rows"><tr><td colspan="7" class="meta">loading...</td></tr></tbody></table>
</main>
<script>
async function load(){
  try{
    const r = await fetch('/api/apps'); const d = await r.json();
    const rows = d.apps || [];
    document.getElementById('rows').innerHTML = rows.length ? rows.map(a => '<tr><td><code>'+a.code+'</code></td><td>'+(a.pet?a.pet.name:'-')+'</td><td>'+(a.slot?a.slot.label:'-')+'</td><td>'+(a.name||'-')+'</td><td>'+(a.phone||'-')+'</td><td><span class="pill'+(a.status==='callback requested'?' warn':'')+'">'+a.status+'</span></td><td class="meta">'+new Date(a.createdAt).toLocaleString()+'</td></tr>').join('') : '<tr><td colspan="7" class="meta">no calls yet</td></tr>';
  }catch(e){ document.getElementById('rows').innerHTML = '<tr><td colspan="7" class="meta">dashboard store not configured</td></tr>'; }
}
load(); setInterval(load, 5000);
</script>`);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/call") return handleCall(request, env);
    if (url.pathname === "/twiml") return new Response(twiml(url.host), { headers: { "content-type": "text/xml" } });
    if (url.pathname === "/admin") return admin();
    if (url.pathname === "/api/apps") return json({ apps: await listApps(env) });
    if (url.pathname === "/api/pets") return json({ pets: PETS, slots: slots() });
    if (url.pathname === "/health") return json({ ok: true, model: MODEL, ai: !!env.AI, kv: !!env.APPS, sms: !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) });
    return landing(url);
  }
};
