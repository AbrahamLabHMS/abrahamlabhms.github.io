const origins = new Set([
  "https://eutils.ncbi.nlm.nih.gov",
  "https://www.ebi.ac.uk",
  "https://api.biorxiv.org",
  "https://api.crossref.org"
]);
const redirects = new Set([301, 302, 303, 307, 308]);
// Responses and transport failures that are worth a second try: rate limiting,
// a gateway or availability error, a timeout, or a dropped connection.
const retryStatuses = new Set([429, 502, 503, 504]);
const retryErrorNames = new Set(["TimeoutError", "AbortError"]);
const longestWait = 60000;

function retryAfterMs(value, now) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function retryable(error) {
  return retryStatuses.has(error?.status) || retryErrorNames.has(error?.name) || error instanceof TypeError;
}

function metadataUrl(input) {
  const url = new URL(input);
  if (!origins.has(url.origin) || url.username || url.password) {
    throw new Error("Metadata request blocked: unapproved source origin");
  }
  url.hash = "";
  return url;
}

export function createMetadataReader({
  fetchImpl = globalThis.fetch,
  headers = {},
  responseLimit = 8 * 1024 * 1024,
  totalLimit = 32 * 1024 * 1024,
  requestLimit = 256,
  // Politeness is opt-in so callers and tests choose it deliberately:
  // minInterval spaces requests to one source (milliseconds between starts),
  // retries repeats a rate-limited or unavailable request, waiting retryDelay,
  // then double, and so on, or as long as the source's Retry-After asks.
  minInterval = 0,
  retries = 0,
  retryDelay = 2000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  clock = Date.now
} = {}) {
  for (const limit of [responseLimit, totalLimit, requestLimit]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid metadata budget");
  }
  for (const [value, most] of [[minInterval, longestWait], [retries, 5], [retryDelay, longestWait]]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > most) throw new Error("Invalid metadata request policy");
  }
  const cache = new Map();
  const gates = new Map();
  let consumed = 0;
  let requests = 0;

  // One request at a time per source, each starting at least minInterval after the last.
  async function pace(origin) {
    if (!minInterval) return;
    const turn = (gates.get(origin) ?? Promise.resolve(0)).then(async (readyAt) => {
      const wait = readyAt - clock();
      if (wait > 0) await sleep(wait);
      return clock() + minInterval;
    });
    gates.set(origin, turn);
    await turn;
  }

  async function load(url) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request(url);
      } catch (error) {
        if (attempt >= retries || !retryable(error)) throw error;
        await sleep(Math.min(longestWait, Math.max(error.retryAfter ?? 0, retryDelay * 2 ** attempt)));
      }
    }
  }

  async function request(initialUrl) {
    let signal;
    let url = initialUrl;
    for (let hop = 0; ; hop++) {
      if (consumed >= totalLimit || requests >= requestLimit) throw new Error("Metadata run budget exceeded");
      await pace(url.origin);
      // The deadline starts after any politeness wait and is shared by redirects.
      signal ??= AbortSignal.timeout(20000);
      signal.throwIfAborted();
      requests++;
      const response = await fetchImpl(url, { headers, signal, redirect: "manual" });
      if (redirects.has(response.status)) {
        await response.body?.cancel().catch(() => {});
        if (hop >= 5) throw new Error("Metadata redirect limit exceeded");
        const location = response.headers.get("location");
        if (!location) throw new Error("Metadata redirect has no destination");
        url = metadataUrl(new URL(location, url));
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw Object.assign(new Error(`${response.status} ${response.statusText} for ${url}`), {
          status: response.status,
          retryAfter: retryAfterMs(response.headers.get("retry-after"), clock())
        });
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Metadata response has no body");
      const chunks = [];
      let size = 0;
      try {
        // Count decoded transport bytes, not the optional Content-Length header.
        for (;;) {
          signal.throwIfAborted();
          const { value, done } = await reader.read();
          if (done) break;
          consumed += value.byteLength;
          size += value.byteLength;
          if (size > responseLimit) throw new Error("Metadata response size limit exceeded");
          if (consumed > totalLimit) throw new Error("Metadata run budget exceeded");
          chunks.push(value);
        }
        return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, size)));
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    }
  }

  return async (input) => {
    const url = metadataUrl(input);
    const key = url.href;
    if (!cache.has(key)) cache.set(key, load(url));
    return cache.get(key);
  };
}
