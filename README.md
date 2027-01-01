# PawLine

A phone line that answers for a small animal shelter.

PawLine picks up a real phone call, talks to the caller in English or Arabic, works out which cat or dog fits their home, books a meet-and-greet at the shelter, texts the confirmation, and leaves the shelter a clean record of every call. It exists for the shelters that have one volunteer and no receptionist: the ones whose missed calls become animals that never get adopted.

- **Track:** Twilio Voice AI Hackathon 2027, Track 1 (the voice AI agent that does real work)
- **Twilio:** Conversation Relay (WebSocket), with a TwiML voice webhook
- **Model:** any LLM, here Cloudflare Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`)
- **Runtime:** Cloudflare Workers, KV for the operator record, Twilio Programmable Messaging for the confirmation text

## How a call works

1. A call to the shelter number hits `/twiml`, which returns `<Connect><ConversationRelay url="wss://HOST/call">`.
2. Twilio opens the WebSocket and sends `setup`. The agent greets the caller.
3. Each caller turn arrives as a `prompt` message (speech to text by Twilio, automatic language detection). The agent sends the transcript to the LLM and gets back one JSON decision: what to say, in which language, and which tool to run.
4. Tools: `search_pets`, `get_pet`, `check_slots`, `book`, `escalate`, `end_call`. A booking writes a record to KV and sends the caller an SMS.
5. If the caller interrupts, the in-flight reply is dropped (`interrupt` message). If the model call fails, a deterministic fallback engine keeps the call alive instead of dead air.

## Endpoints

| Path | What it is |
|---|---|
| `/` | Public page, shelter pets, links to the dashboard |
| `/twiml` | Voice webhook for the Twilio number |
| `/call` | Conversation Relay WebSocket |
| `/admin` | Operator dashboard: every booking and callback, refreshed every 5s |
| `/api/apps` | JSON behind the dashboard |
| `/api/pets` | Pet list and open slots |
| `/health` | Model, bindings, SMS configured or not |

## Run it

```bash
npm install -g wrangler
wrangler kv namespace create APPS      # paste the id into wrangler.toml
wrangler deploy
wrangler secret put TWILIO_ACCOUNT_SID
wrangler secret put TWILIO_AUTH_TOKEN
wrangler secret put TWILIO_FROM_NUMBER
```

Then point the Twilio number's voice webhook at `https://HOST/twiml` (HTTP POST).

## Test it without a phone call

```bash
node simulate.mjs wss://HOST/call en
node simulate.mjs wss://HOST/call ar
```

The simulator opens the same WebSocket Twilio opens, sends the same `setup` and `prompt` messages, and prints what the agent would say. It is how the conversation was developed and how a regression is caught.

## Files

- `worker.js` - the whole app: TwiML, WebSocket agent, tools, dashboard
- `simulate.mjs` - call simulator
- `ARCHITECTURE.md` - how the pieces fit, and the failure behaviour

MIT licensed.
