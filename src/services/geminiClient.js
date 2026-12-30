// Asks Gemini and returns the quickest good answer.
//
// GEMINI_API_KEYS holds one or more keys, separated by commas. Each question goes to the key and model that
// answered fastest lately; when it is slow or fails, the next one is asked too, and the first good answer wins.
// A key that has used up its limit rests until Google says it may be used again. Keys are never logged.

const MODELS = () => (process.env.GEMINI_MODELS || "gemini-helium,gemini-4-hydrogen").split(",").map((s) => s.trim()).filter(Boolean);
const KEYS = () => (process.env.GEMINI_API_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean);
export const ASK_NEXT_AFTER_MS = 4000;
export const GIVE_UP_AFTER_MS = 45000;
const BUSY_REST_MS = 15000;

/** "key number:model" → { ms: how long it lately took, restUntil } */
const seen = new Map();
let turn = 0;
export const resetGemini = () => {
  seen.clear();
  turn = 0;
};

export const hasGeminiKey = () => KEYS().length > 0;

/** Every key with every model, best first: rested, first model first, then the quickest; new keys take turns. */
export const lanes = (now = Date.now()) => {
  const keys = KEYS();
  const first = turn++;
  return MODELS()
    .flatMap((model, m) => keys.map((key, k) => ({ id: `${k}:${model}`, key, model, m, order: (k - (first % keys.length) + keys.length) % keys.length })))
    .filter((l) => !(seen.get(l.id)?.restUntil > now))
    .sort((a, b) => a.m - b.m || (seen.get(a.id)?.ms ?? 0) - (seen.get(b.id)?.ms ?? 0) || a.order - b.order);
};

const restFrom = (status, body) => {
  if (status === 429) {
    const wait = body?.error?.details?.find((d) => d.retryDelay)?.retryDelay;
    return Math.max(1000, (parseFloat(wait) || 60) * 1000);
  }
  if (status === 400 || status === 401 || status === 403) return 60 * 60 * 1000; // the key itself is refused
  return status === 404 ? 60 * 60 * 1000 : BUSY_REST_MS;
};

const askOne = async (lane, body, signal) => {
  const started = Date.now();
  const note = (patch) => seen.set(lane.id, { ...seen.get(lane.id), ...patch });
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(lane.model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": lane.key },
      body,
      signal,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      note({ restUntil: Date.now() + restFrom(res.status, json) });
      throw new Error(`Gemini ${res.status}`);
    }
    const text = (json?.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
    const answer = JSON.parse(text);
    note({ ms: Date.now() - started, restUntil: 0 });
    return answer;
  } catch (err) {
    // Lost the race or took too long: remember it as slow, so another goes first next time.
    if (signal.aborted) note({ ms: Math.max(seen.get(lane.id)?.ms ?? 0, Date.now() - started) });
    throw err;
  }
};

/** request: the body for generateContent, asking for JSON. Resolves with the parsed answer or rejects. */
export const askGemini = (request, { nextAfter = ASK_NEXT_AFTER_MS, giveUpAfter = GIVE_UP_AFTER_MS } = {}) =>
  new Promise((resolve, reject) => {
    const waiting = lanes();
    if (!waiting.length) return reject(new Error("No Gemini key is free right now."));
    const body = JSON.stringify(request);
    const stop = new AbortController();
    let running = 0;
    let done = false;
    let timer;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(end);
      stop.abort();
      fn(value);
    };
    const end = setTimeout(() => finish(reject, new Error("Gemini did not answer in time.")), giveUpAfter);
    const next = () => {
      if (done) return;
      clearTimeout(timer);
      const lane = waiting.shift();
      if (!lane) return;
      running += 1;
      timer = setTimeout(next, nextAfter);
      askOne(lane, body, stop.signal).then(
        (answer) => finish(resolve, answer),
        (err) => {
          running -= 1;
          if (waiting.length) next();
          else if (running === 0) finish(reject, err);
        },
      );
    };
    next();
  });
