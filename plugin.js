// AnimeAV1 for Kino — v1.8.5 (código de la 1.7.21 + pantalla propia estilo Megaplay)
//
// Why Voe comes first: MP4Upload serves AnimeAV1's files as AV1 10-bit at 1440x1080. A phone
// decodes that in software, but most Android TVs and Fire TV Sticks have no AV1 decoder and
// cannot keep up, so the video never starts or stutters. Voe re-encodes the same episode to
// H.264 720p HLS, which every TV plays. MP4Upload stays as the fallback (or first, if the
// person picks it in Configurar).
//
// Data comes from SvelteKit's `__data.json` endpoints instead of scraping HTML: the same
// payload the site's own pages hydrate from, so a layout change does not break us.

const BASE = "https://animeav1.com";
const CDN = "https://cdn.animeav1.com";
const BROWSER_UA =
  "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const SEARCH_PAGES = 3;

// ---------------------------------------------------------------------------------------------
// SvelteKit data

// Rebuilds a devalue-flattened array (what `__data.json` nodes carry) into plain values.
function unflatten(flat) {
  const cache = new Map();
  function get(i) {
    if (typeof i !== "number" || i < 0) return undefined;
    if (cache.has(i)) return cache.get(i);
    const v = flat[i];
    if (Array.isArray(v)) {
      // A typed value (["Date", "..."], ["Map", ...]) starts with a string tag.
      if (typeof v[0] === "string") {
        cache.set(i, v[1]);
        return v[1];
      }
      const out = [];
      cache.set(i, out);
      for (const x of v) out.push(get(x));
      return out;
    }
    if (v && typeof v === "object") {
      const out = {};
      cache.set(i, out);
      for (const k of Object.keys(v)) out[k] = get(v[k]);
      return out;
    }
    cache.set(i, v);
    return v;
  }
  return get(0);
}

async function loadData(path, what) {
  const r = await kino.fetch(`${BASE}${path}/__data.json`, {
    headers: { Accept: "application/json" },
  });
  if (r.status === 404) throw kino.error("not_found", `${what}: ${path}`);
  if (r.status === 429) throw kino.error("rate_limited", `${what}: HTTP 429`);
  if (!r.ok) throw kino.error("unavailable", `${what}: HTTP ${r.status}`);
  const body = await r.json();
  if (body.type === "redirect" || body.type === "error") {
    throw kino.error("not_found", `${what}: ${body.type} ${path}`);
  }
  // The page's own node is the last one with data; the earlier ones are layouts (auth, menus).
  const nodes = (body.nodes || []).filter((n) => n && n.type === "data" && Array.isArray(n.data));
  if (nodes.length === 0) throw kino.error("unavailable", `${what}: empty __data.json`);
  return unflatten(nodes[nodes.length - 1].data);
}

// ---------------------------------------------------------------------------------------------
// Items

function isMovie(media) {
  const c = media.category || {};
  return c.slug === "pelicula" || c.malId === "Movie";
}

function toItem(media) {
  const id = String(media.id);
  const movie = isMovie(media);
  const item = {
    id,
    // A movie is resolved as its episode 1; `resolve` accepts a bare slug for that.
    ref: media.slug,
    title: media.title,
    kind: movie ? "movie" : "series",
    poster: `${CDN}/covers/${id}.jpg`,
    backdrop: `${CDN}/backdrops/${id}.jpg`,
    genres: ["Anime"],
  };
  if (media.synopsis) item.overview = String(media.synopsis).trim();
  const year = String(media.startDate || "").slice(0, 4);
  if (/^\d{4}$/.test(year)) item.year = year;
  return item;
}

async function searchOnce(q) {
  const enc = encodeURIComponent(q).replace(/%20/g, "+");
  const first = await loadSearch(enc, 1);
  const items = [...first.items];
  const pages = Math.min(first.totalPages, SEARCH_PAGES);
  for (let p = 2; p <= pages; p++) {
    try {
      items.push(...(await loadSearch(enc, p)).items);
    } catch (_) {
      break; // page 1 is enough to answer
    }
  }
  return items;
}

async function loadSearch(enc, page) {
  const r = await kino.fetch(
    `${BASE}/catalogo/__data.json?search=${enc}` + (page > 1 ? `&page=${page}` : ""),
    { headers: { Accept: "application/json" } }
  );
  if (r.status === 429) throw kino.error("rate_limited", "search: HTTP 429");
  if (!r.ok) throw kino.error("unavailable", "search: HTTP " + r.status);
  const body = await r.json();
  const nodes = (body.nodes || []).filter((n) => n && n.type === "data" && Array.isArray(n.data));
  const data = nodes.length ? unflatten(nodes[nodes.length - 1].data) : {};
  return {
    items: (data.results || []).filter((m) => m && m.id != null && m.slug && m.title).map(toItem),
    totalPages: (data.pagination && data.pagination.totalPages) || 1,
  };
}

export async function search(query) {
  const tries = [query.q, query.originalTitle, ...(query.altTitles || [])]
    .map((s) => (s || "").trim())
    .filter((s, i, all) => s && all.indexOf(s) === i);

  for (const q of tries) {
    const items = await searchOnce(q);
    if (items.length === 0) continue;
    const seen = new Set();
    const unique = items.filter((it) => !seen.has(it.id) && seen.add(it.id));
    // `type` is only a hint: put the kind it names first, keep the rest.
    if (query.type === "movie" || query.type === "series") {
      unique.sort((a, b) => (a.kind === query.type ? 0 : 1) - (b.kind === query.type ? 0 : 1));
    }
    return unique.slice(0, 100);
  }
  return [];
}

// ---------------------------------------------------------------------------------------------
// Episodes

export async function episodes(ref) {
  const slug = String(ref).split("/")[0];
  const data = await loadData(`/media/${slug}`, "episodes");
  const media = data.media;
  if (!media) throw kino.error("not_found", "episodes: no media for " + slug);

  const id = String(media.id);
  const nums = [...new Set((media.episodes || []).map((e) => Number(e && e.number)))]
    .filter((n) => Number.isInteger(n) && n >= 1)
    .sort((a, b) => a - b);
  if (nums.length === 0) throw kino.error("not_found", "episodes: none listed for " + slug);

  const series = {
    title: media.title,
    poster: `${CDN}/covers/${id}.jpg`,
    backdrop: `${CDN}/backdrops/${id}.jpg`,
  };
  if (media.synopsis) series.overview = String(media.synopsis).trim();
  const year = String(media.startDate || "").slice(0, 4);
  if (/^\d{4}$/.test(year)) series.year = year;

  return {
    series,
    episodes: nums.map((n) => ({
      season: 1,
      number: n,
      ref: `${slug}/${n}`,
      still: `${CDN}/screenshots/${id}/${n}.jpg`,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Hosters

function decodeEscapes(s) {
  return String(s).replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\\//g, "/");
}

// MP4Upload: one progressive MP4 (AV1 10-bit 1080p today) on a:183-style hosts that only answer
// with the site's Referer.
async function fromMp4Upload(embedUrl) {
  const r = await kino.fetch(embedUrl, { headers: { "User-Agent": BROWSER_UA } });
  if (!r.ok) throw new Error("mp4upload HTTP " + r.status);
  const html = await r.text();
  const m =
    html.match(/src\s*:\s*["'](https?:\/\/[^"']+\.mp4[^"']*)["']/i) ||
    html.match(/["']?file["']?\s*:\s*["'](https?:\/\/[^"']+)["']/i) ||
    html.match(/<source[^>]+src\s*=\s*["'](https?:\/\/[^"']+)["']/i);
  if (!m) throw new Error("mp4upload: no video in embed");
  return {
    url: decodeEscapes(m[1]),
    mime: "video/mp4",
    headers: { Referer: "https://www.mp4upload.com/", "User-Agent": BROWSER_UA },
    expiresInSeconds: 3600,
  };
}

// Voe hides its sources in a JSON-wrapped string: rot13, junk markers, base64, a -3 char shift,
// reversed, base64 again.
function voeDecode(packed) {
  let s = packed.replace(/[a-zA-Z]/g, (c) => {
    const base = c <= "Z" ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
  for (const junk of ["@$", "^^", "~@", "%?", "*~", "!!", "#&"]) s = s.split(junk).join("");
  s = atob(s);
  let shifted = "";
  for (let i = 0; i < s.length; i++) shifted += String.fromCharCode(s.charCodeAt(i) - 3);
  return JSON.parse(atob(shifted.split("").reverse().join("")));
}

function voeSourceFrom(html) {
  const packed = html.match(/<script type="application\/json">\s*\[\s*"([^"]+)"\s*\]\s*<\/script>/);
  if (packed) {
    const data = voeDecode(packed[1]);
    if (data && data.source) return data.source;
  }
  // Older Voe pages.
  const hls = html.match(/["']hls["']\s*:\s*["']([^"']+)["']/);
  if (hls) {
    const v = hls[1];
    return v.startsWith("http") ? v : atob(v);
  }
  return null;
}

// Voe: voe.sx answers with a JS redirect to a mirror domain that rotates now and then; the
// mirror holds the player. The HLS lives on a CDN whose domain rotates too (hence streamHosts).
async function fromVoe(embedUrl) {
  let url = embedUrl;
  for (let hop = 0; hop < 3; hop++) {
    const r = await kino.fetch(url, { headers: { "User-Agent": BROWSER_UA } });
    if (!r.ok) throw new Error("voe HTTP " + r.status);
    const html = await r.text();
    const source = voeSourceFrom(html);
    if (source) {
      return {
        url: source,
        mime: "application/vnd.apple.mpegurl",
        headers: { "User-Agent": BROWSER_UA },
        expiresInSeconds: 3 * 3600,
      };
    }
    const next = html.match(/window\.location\.href\s*=\s*['"]([^'"]+)['"]/);
    if (!next) break;
    url = next[1];
  }
  throw new Error("voe: no source in page");
}

// ---------------------------------------------------------------------------------------------
// More hosters (v1.5.0): YourUpload, StreamTape and UPNShare.
//
// Every link is checked with a tiny request (2 bytes of the video, or the first playlist and
// segment) BEFORE it is returned. A dead or refused link throws, and resolve() simply moves on to
// the next server instead of leaving the person on "Cargando video…".

function decodeHtml(s) {
  return String(s).replace(/&amp;/g, "&").replace(/&#x2F;/gi, "/").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
}

function resolveUrl(base, rel) {
  try {
    return new URL(rel, base).href;
  } catch (_) {
    return rel;
  }
}

// A progressive video link is good only if the server answers a 2-byte range request.
async function checkVideo(url, headers) {
  const r = await kino.fetch(url, {
    headers: Object.assign({ Range: "bytes=0-1" }, headers),
    timeoutMs: 8000,
  });
  if (r.status !== 200 && r.status !== 206) throw new Error("HTTP " + r.status);
  return r;
}

// An HLS link is good if the playlist loads, and so does the first segment of the first variant.
async function checkHls(url, headers) {
  const get = async (u, h) => {
    const r = await kino.fetch(u, { headers: h, timeoutMs: 8000 });
    if (r.status !== 200 && r.status !== 206) throw new Error("HTTP " + r.status);
    return r;
  };
  const linesOf = (t) => String(t).split("\n").map((l) => l.trim()).filter(Boolean);
  let playlistUrl = url;
  let text = await (await get(playlistUrl, headers)).text();
  if (text.indexOf("#EXTM3U") === -1) throw new Error("not a playlist");
  let lines = linesOf(text);
  if (lines.some((l) => l.indexOf("#EXT-X-STREAM-INF") === 0)) {
    const variant = lines.find((l) => l.charAt(0) !== "#");
    if (!variant) throw new Error("empty master playlist");
    playlistUrl = resolveUrl(playlistUrl, variant);
    text = await (await get(playlistUrl, headers)).text();
    lines = linesOf(text);
  }
  const seg = lines.find((l) => l.charAt(0) !== "#");
  if (!seg) throw new Error("no segments in playlist");
  await get(resolveUrl(playlistUrl, seg), Object.assign({ Range: "bytes=0-1" }, headers));
}

// YourUpload: the embed page names the mp4 in its og:video tag, and the file host answers 500 unless
// the request carries YourUpload's own Referer.
async function fromYourUpload(embedUrl) {
  const r = await kino.fetch(embedUrl, { headers: { "User-Agent": BROWSER_UA, Referer: BASE + "/" } });
  if (!r.ok) throw new Error("yourupload HTTP " + r.status);
  const html = await r.text();
  const m =
    html.match(/<meta[^>]+og:video["'][^>]*content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+og:video["']/i) ||
    html.match(/file\s*:\s*["'](https?:\/\/[^"']+)["']/i);
  if (!m) throw new Error("yourupload: no video in embed");
  const url = decodeHtml(decodeEscapes(m[1]));
  const headers = { Referer: "https://www.yourupload.com/", "User-Agent": BROWSER_UA };
  await checkVideo(url, headers);
  return { url, mime: "video/mp4", headers, expiresInSeconds: 1800 };
}

// StreamTape: the page's own script assembles the link in two pieces
//   el.innerHTML = '//streamtape.com/get_vide' + ('xcdo?id=...&token=...').substring(2).substring(1)
// (a decoy copy of the link sits in the HTML with a wrong token). get_video answers with a redirect
// to the real file, which is signed for the caller's IP; the final address is what the player gets.
async function fromStreamTape(embedUrl) {
  const r = await kino.fetch(embedUrl, { headers: { "User-Agent": BROWSER_UA, Referer: BASE + "/" } });
  if (!r.ok) throw new Error("streamtape HTTP " + r.status);
  const html = await r.text();
  const re = /getElementById\(\s*['"](?:robotlink|ideoolink|norobotlink)['"]\s*\)\.innerHTML\s*=\s*['"]([^'"]*)['"]\s*\+\s*\(\s*['"]([^'"]*)['"]\s*\)((?:\s*\.substring\(\s*\d+\s*\))*)/g;
  const links = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    let tail = m[2];
    const cuts = m[3].match(/\d+/g) || [];
    for (let i = 0; i < cuts.length; i++) tail = tail.substring(Number(cuts[i]));
    const head = m[1];
    links.push((head.indexOf("//") === 0 ? "https:" : "") + head + tail);
  }
  if (links.length === 0) throw new Error("streamtape: no link in embed");
  let lastErr;
  for (const link of links.slice(0, 3)) {
    try {
      const v = await checkVideo(link, { "User-Agent": BROWSER_UA });
      return {
        url: v.url || link,
        mime: "video/mp4",
        headers: { "User-Agent": BROWSER_UA },
        expiresInSeconds: 900,
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("streamtape: no working link");
}

// --- AES-128-CBC decrypt, plain JS (UPNShare answers with hex of an AES-CBC encrypted JSON) --------
const AES_SBOX_HEX = "637c777bf26b6fc53001672bfed7ab76ca82c97dfa5947f0add4a2af9ca472c0b7fd9326363ff7cc34a5e5f171d8311504c723c31896059a071280e2eb27b27509832c1a1b6e5aa0523bd6b329e32f8453d100ed20fcb15b6acbbe394a4c58cfd0efaafb434d338545f9027f503c9fa851a3408f929d38f5bcb6da2110fff3d2cd0c13ec5f974417c4a77e3d645d197360814fdc222a908846eeb814de5e0bdbe0323a0a4906245cc2d3ac629195e479e7c8376d8dd54ea96c56f4ea657aae08ba78252e1ca6b4c6e8dd741f4bbd8b8a703eb5664803f60e613557b986c11d9ee1f8981169d98e949b1e87e9ce5528df8ca1890dbfe6426841992d0fb054bb16";
const AES_SBOX = new Uint8Array(256);
const AES_INV = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  AES_SBOX[i] = parseInt(AES_SBOX_HEX.substr(i * 2, 2), 16);
  AES_INV[AES_SBOX[i]] = i;
}
function aesMul(a, b) {
  let p = 0;
  while (b) {
    if (b & 1) p ^= a;
    a = ((a << 1) ^ (a & 0x80 ? 0x11b : 0)) & 0xff;
    b >>= 1;
  }
  return p;
}
const AES_M9 = new Uint8Array(256), AES_M11 = new Uint8Array(256), AES_M13 = new Uint8Array(256), AES_M14 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  AES_M9[i] = aesMul(i, 9);
  AES_M11[i] = aesMul(i, 11);
  AES_M13[i] = aesMul(i, 13);
  AES_M14[i] = aesMul(i, 14);
}
function aesExpandKey(key) {
  const w = new Uint8Array(176);
  w.set(key);
  let rcon = 1;
  for (let i = 16; i < 176; i += 4) {
    let t0 = w[i - 4], t1 = w[i - 3], t2 = w[i - 2], t3 = w[i - 1];
    if (i % 16 === 0) {
      const x = t0;
      t0 = AES_SBOX[t1] ^ rcon;
      t1 = AES_SBOX[t2];
      t2 = AES_SBOX[t3];
      t3 = AES_SBOX[x];
      rcon = ((rcon << 1) ^ (rcon & 0x80 ? 0x11b : 0)) & 0xff;
    }
    w[i] = w[i - 16] ^ t0;
    w[i + 1] = w[i - 15] ^ t1;
    w[i + 2] = w[i - 14] ^ t2;
    w[i + 3] = w[i - 13] ^ t3;
  }
  return w;
}
function aesDecryptBlock(w, input, out) {
  let s = new Uint8Array(16);
  const t = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = input[i] ^ w[160 + i];
  for (let round = 9; round >= 0; round--) {
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[((c + r) % 4) * 4 + r] = s[c * 4 + r];
    for (let i = 0; i < 16; i++) s[i] = AES_INV[t[i]] ^ w[round * 16 + i];
    if (round > 0) {
      for (let c = 0; c < 4; c++) {
        const a0 = s[c * 4], a1 = s[c * 4 + 1], a2 = s[c * 4 + 2], a3 = s[c * 4 + 3];
        s[c * 4] = AES_M14[a0] ^ AES_M11[a1] ^ AES_M13[a2] ^ AES_M9[a3];
        s[c * 4 + 1] = AES_M9[a0] ^ AES_M14[a1] ^ AES_M11[a2] ^ AES_M13[a3];
        s[c * 4 + 2] = AES_M13[a0] ^ AES_M9[a1] ^ AES_M14[a2] ^ AES_M11[a3];
        s[c * 4 + 3] = AES_M11[a0] ^ AES_M13[a1] ^ AES_M9[a2] ^ AES_M14[a3];
      }
    }
  }
  out.set(s);
}
// hex string in -> text out; key and iv are 16-character strings.
function aesCbcDecryptHex(hex, keyText, ivText) {
  const clean = String(hex).trim();
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 32 !== 0) throw new Error("not AES-CBC hex");
  const data = new Uint8Array(clean.length / 2);
  for (let i = 0; i < data.length; i++) data[i] = parseInt(clean.substr(i * 2, 2), 16);
  const w = aesExpandKey(Uint8Array.from(keyText, (c) => c.charCodeAt(0)));
  let prev = Uint8Array.from(ivText, (c) => c.charCodeAt(0));
  const out = new Uint8Array(data.length);
  const block = new Uint8Array(16);
  for (let off = 0; off < data.length; off += 16) {
    aesDecryptBlock(w, data.subarray(off, off + 16), block);
    for (let i = 0; i < 16; i++) out[off + i] = block[i] ^ prev[i];
    prev = data.subarray(off, off + 16);
  }
  const pad = out[out.length - 1];
  const end = pad >= 1 && pad <= 16 ? out.length - pad : out.length;
  return new TextDecoder().decode(out.subarray(0, end));
}

// UPNShare: /api/v1/video answers with the player's settings, encrypted with a fixed key that the
// site's own player uses. Inside: "cfNative" (the playlist served through the player's own host)
// and "source" (the same playlist on a bare IP). Both need the player's Referer.
const UPN_KEY = "kiemtienmua911ca";
const UPN_IV = "1234567890oiuytr";
async function fromUpnShare(embedUrl) {
  const id = (String(embedUrl).split("#")[1] || "").replace(/^\//, "");
  const om = String(embedUrl).match(/^https?:\/\/[^\/#?]+/);
  if (!id || !om) throw new Error("upnshare: bad embed url");
  const origin = om[0];
  const headers = { Referer: origin + "/", "User-Agent": BROWSER_UA };
  const api = origin + "/api/v1/video?id=" + encodeURIComponent(id) + "&w=1920&h=1080&r=" + encodeURIComponent(BASE + "/");
  const r = await kino.fetch(api, { headers });
  if (!r.ok) throw new Error("upnshare api HTTP " + r.status);
  let info;
  try {
    info = JSON.parse(aesCbcDecryptHex(await r.text(), UPN_KEY, UPN_IV));
  } catch (e) {
    throw new Error("upnshare: cannot read reply (" + (e && e.message) + ")");
  }
  const candidates = [info.cfNative, info.source]
    .filter((s) => typeof s === "string" && s)
    .map((s) => resolveUrl(origin + "/", s));
  if (candidates.length === 0) throw new Error("upnshare: no playlist in reply");
  let lastErr;
  for (const url of candidates) {
    try {
      await checkHls(url, headers);
      return { url, mime: "application/vnd.apple.mpegurl", headers, expiresInSeconds: 1800 };
    } catch (e) {
      lastErr = e;
      kino.log("animeav1 upnshare candidate failed:", e && e.message);
    }
  }
  throw lastErr || new Error("upnshare: no playable link");
}

const RESOLVERS = {
  Voe: fromVoe,
  MP4Upload: fromMp4Upload,
  YourUpload: fromYourUpload,
  StreamTape: fromStreamTape,
  UPNShare: fromUpnShare,
};

// ---------------------------------------------------------------------------------------------
// Resolve

function languagesToTry() {
  switch (kino.config.get("idioma")) {
    case "sub":
      return ["SUB"];
    case "dub-sub":
      return ["DUB", "SUB"];
    default:
      return ["DUB"];
  }
}

// Voe first (H.264 720p plays on every TV), then UPNShare (H.264 up to 1080p), then the plain mp4
// hosters, whose files are AV1 and stutter on many TVs. The person's pick in Configurar goes first.
const SERVER_KEYS = {
  voe: "Voe",
  mp4upload: "MP4Upload",
  yourupload: "YourUpload",
  streamtape: "StreamTape",
  upnshare: "UPNShare",
};
const DEFAULT_ORDER = ["Voe", "UPNShare", "MP4Upload", "YourUpload", "StreamTape"];

function serverOrder() {
  const first = SERVER_KEYS[kino.config.get("servidor")];
  return first ? [first].concat(DEFAULT_ORDER.filter((s) => s !== first)) : DEFAULT_ORDER;
}

// resolve() has 20 s in total; stop starting new servers a bit before that.
const RESOLVE_BUDGET_MS = 15000;

export async function resolve(ref) {
  const [slug, rawNum] = String(ref).split("/");
  let number = rawNum || "1";
  let data;
  try {
    data = await loadData(`/media/${slug}/${number}`, "resolve");
  } catch (e) {
    // A movie (bare slug) may not have an episode "1": use the first one the site lists.
    if (rawNum) throw e;
    const media = (await loadData(`/media/${slug}`, "resolve")).media || {};
    const nums = (media.episodes || []).map((x) => Number(x && x.number)).filter((n) => n >= 0);
    if (nums.length === 0) throw e;
    number = String(Math.min(...nums));
    data = await loadData(`/media/${slug}/${number}`, "resolve");
  }
  const embeds = data.embeds || {};

  const langs = languagesToTry();
  const order = serverOrder();
  const failures = [];
  const started = Date.now();

  for (const lang of langs) {
    const list = (embeds[lang] || []).filter((e) => e && e.url && RESOLVERS[e.server]);
    list.sort((a, b) => order.indexOf(a.server) - order.indexOf(b.server));
    for (const e of list) {
      if (Date.now() - started > RESOLVE_BUDGET_MS) {
        failures.push(`${lang}/${e.server}: skipped, out of time`);
        continue;
      }
      try {
        return await RESOLVERS[e.server](e.url);
      } catch (err) {
        if (err && err.code === "host_not_allowed") failures.push(`${lang}/${e.server}: host rejected`);
        else failures.push(`${lang}/${e.server}: ${err && err.message}`);
        kino.log("animeav1:", lang, e.server, "failed:", err && err.message);
      }
    }
  }

  const offered = Object.keys(embeds).filter((k) => (embeds[k] || []).length).join(", ") || "none";
  if (failures.length === 0) {
    throw kino.error(
      "not_found",
      `no ${langs.join("/")} source for ${slug}/${number} (site offers: ${offered})`
    );
  }
  throw kino.error("unavailable", failures.join("; "));
}

// ---------------------------------------------------------------------------------------------
// Home and categories (v1.2.0)
//
// The site filters its catalog with query params: page, order, status, genre, category, minYear,
// maxYear, search. Their accepted VALUES for order/status are not documented, so the plugin tries
// a few likely ones and keeps the first that really changes the results. A row that cannot be
// built is simply left out; it never breaks the others.

const ROW_LIMIT = 60;
const PAGE_LIMIT = 100;

// [slug on the site, name shown]. Kino's Categorías only accepts a closed list of groups
// (peliculas, series, anime, infantil, documentales, deportes, noticias, musica,
// entretenimiento, otros), so every genre row goes under "anime".
const GENEROS = [
  ["accion", "Acción"],
  ["aventura", "Aventura"],
  ["comedia", "Comedia"],
  ["drama", "Drama"],
  ["fantasia", "Fantasía"],
  ["ciencia-ficcion", "Ciencia ficción"],
  ["romance", "Romance"],
  ["shounen", "Shounen"],
  ["misterio", "Misterio"],
  ["terror", "Terror"],
  ["deportes", "Deportes"],
  ["slice-of-life", "Slice of life"],
];

const ORDER_CANDIDATES = ["popular", "popularity", "views", "score", "rating"];
const STATUS_CANDIDATES = ["emision", "en-emision", "airing", "1"];
const MOVIE_CANDIDATES = ["pelicula", "peliculas", "movie"];

async function loadCatalog(params, page) {
  const qs = Object.keys(params)
    .map((k) => `${k}=${encodeURIComponent(params[k])}`)
    .concat(page > 1 ? [`page=${page}`] : [])
    .join("&");
  const r = await kino.fetch(`${BASE}/catalogo/__data.json${qs ? "?" + qs : ""}`, {
    headers: { Accept: "application/json" },
  });
  if (r.status === 429) throw kino.error("rate_limited", "catalog: HTTP 429");
  if (!r.ok) throw kino.error("unavailable", "catalog: HTTP " + r.status);
  const body = await r.json();
  const nodes = (body.nodes || []).filter((n) => n && n.type === "data" && Array.isArray(n.data));
  const data = nodes.length ? unflatten(nodes[nodes.length - 1].data) : {};
  const raw = (data.results || []).filter((m) => m && m.id != null && m.slug && m.title);
  return {
    raw,
    items: raw.map(toItem),
    totalPages: (data.pagination && data.pagination.totalPages) || 1,
    orderKey: data.orderKey,
  };
}

let baselineIds = null;
async function baseline() {
  if (!baselineIds) {
    const b = await loadCatalog({}, 1);
    baselineIds = b.raw.slice(0, 10).map((m) => m.id).join(",");
  }
  return baselineIds;
}

// Tries each candidate params object; returns the first one whose results differ from the
// unfiltered catalog (or whose orderKey is no longer "default").
async function pickParams(candidates, extra) {
  const base = await baseline();
  for (const c of candidates) {
    try {
      const p = Object.assign({}, extra, c);
      const res = await loadCatalog(p, 1);
      const ids = res.raw.slice(0, 10).map((m) => m.id).join(",");
      if (res.raw.length > 0 && (ids !== base || (res.orderKey && res.orderKey !== "default"))) {
        return p;
      }
    } catch (e) {
      kino.log("animeav1 probe failed:", JSON.stringify(c), e && e.message);
    }
  }
  return null;
}

// Rows are described by a ref string: "ord", "emi", "peli", "serie", "eps", "gen:<slug>".
async function paramsFor(ref) {
  if (ref === "ord") return pickParams(ORDER_CANDIDATES.map((o) => ({ order: o })));
  if (ref === "emi") return pickParams(STATUS_CANDIDATES.map((s) => ({ status: s })));
  if (ref === "peli") return pickParams(MOVIE_CANDIDATES.map((c) => ({ category: c })));
  if (ref.startsWith("gen:")) return { genre: ref.slice(4) };
  return null;
}

function mediaFromEpisode(e) {
  const m = e && e.media;
  if (!m || m.id == null || !m.slug || !m.title) return null;
  const it = toItem(m);
  if (e.number != null) {
    it.badges = ["EP " + e.number];
    // New shows often lack a backdrop; the latest episode's screenshot always exists.
    it.backdrop = `${CDN}/screenshots/${it.id}/${e.number}.jpg`;
  }
  return it;
}

let homeCache = null;
async function loadHome() {
  if (!homeCache) homeCache = await loadData("", "home");
  return homeCache;
}

function dedupe(items) {
  const seen = new Set();
  return items.filter((it) => !seen.has(it.id) && seen.add(it.id));
}

async function buildRow(def) {
  const [id, title, ref, genre] = def;
  let items = [];
  try {
    if (id === "eps") {
      const d = await loadHome();
      items = dedupe((d.latestEpisodes || []).map(mediaFromEpisode).filter(Boolean));
    } else if (id === "serie") {
      const res = await loadCatalog({}, 1);
      const raw = res.raw.filter((m) => !isMovie(m));
      items = raw.map(toItem);
    } else {
      const p = await paramsFor(ref);
      if (p) items = (await loadCatalog(p, 1)).items;
      else if (id === "emi") {
        // Fallback: what got a new episode lately is what is airing.
        const d = await loadHome();
        items = dedupe((d.latestEpisodes || []).map(mediaFromEpisode).filter(Boolean));
      }
    }
  } catch (e) {
    kino.log("animeav1 row", id, "failed:", e && e.message);
  }
  if (items.length === 0) return null;
  const row = { id, title, items: items.slice(0, ROW_LIMIT) };
  if (id !== "eps") row.ref = ref;
  if (genre) row.genre = genre;
  return row;
}

// Keeps only backdrops that exist and puts items that have one first: the app uses the first
// item's backdrop as the cover of each category tile (and the banner for the first row).
// If none of the checked items has a backdrop, the first item falls back to its poster.
const backdropOk = new Map();
async function hasBackdrop(it) {
  if (!it.backdrop) return false;
  if (!backdropOk.has(it.backdrop)) {
    backdropOk.set(
      it.backdrop,
      (async () => {
        try {
          const r = await kino.fetch(it.backdrop, { method: "HEAD" });
          return !!r.ok;
        } catch (_) {
          return false;
        }
      })()
    );
  }
  return backdropOk.get(it.backdrop);
}

async function withVerifiedBackdrops(items, n) {
  const head = items.slice(0, n);
  const checks = await Promise.all(head.map(hasBackdrop));
  const good = [];
  const rest = [];
  head.forEach((it, i) => {
    if (checks[i]) good.push(it);
    else {
      const copy = Object.assign({}, it);
      delete copy.backdrop;
      rest.push(copy);
    }
  });
  const out = [...good, ...rest, ...items.slice(n)];
  if (good.length === 0 && out.length > 0 && out[0].poster) out[0].backdrop = out[0].poster;
  return out;
}

export async function home() {
  const defs = [
    ["emi", "En emisión", "emi", "anime"],
    ["eps", "Últimos episodios", "eps", null],
    ["ord", "Populares", "ord", "anime"],
    ["peli", "Películas", "peli", "peliculas"],
    ["serie", "Series", "serie", "series"],
    ...GENEROS.map(([slug, name]) => ["gen-" + slug, name, "gen:" + slug, "anime"]),
  ];
  const rowsRaw = await Promise.all(defs.map(buildRow));
  const rows = rowsRaw.filter(Boolean);
  await Promise.all(
    rows.map(async (row, i) => {
      try {
        row.items = await withVerifiedBackdrops(row.items, i === 0 ? 8 : 4);
      } catch (_) {}
    })
  );
  if (rows.length === 0) throw kino.error("unavailable", "home: no rows could be built");
  return rows;
}

// ---------------------------------------------------------------------------------------------
// Own section (v1.6.0): the tabbed screen with the plugin's name and color, like the TMDB plugin.
// Kino calls section({ tab }) and expects { tabs, tab, rows, hero? }.

const SECTION_TABS = [
  { id: "inicio", label: "Inicio" },
  { id: "peliculas", label: "Películas" },
  { id: "series", label: "Series" },
  { id: "generos", label: "Géneros" },
];

function defsForTab(tab) {
  if (tab === "peliculas") return [["peli", "Películas", "peli", "peliculas"]];
  if (tab === "series") return [["serie", "Series", "serie", "series"]];
  if (tab === "generos") return GENEROS.map(([slug, name]) => ["gen-" + slug, name, "gen:" + slug, "anime"]);
  return [
    ["emi", "En emisión", "emi", "anime"],
    ["eps", "Últimos episodios", "eps", null],
    ["ord", "Populares", "ord", "anime"],
  ];
}

export async function section(arg) {
  const wanted = arg && arg.tab ? String(arg.tab) : "inicio";
  const tab = SECTION_TABS.some((t) => t.id === wanted) ? wanted : "inicio";
  const rowsRaw = await Promise.all(defsForTab(tab).map(buildRow));
  const rows = rowsRaw.filter(Boolean);
  await Promise.all(
    rows.map(async (row, i) => {
      try {
        row.items = await withVerifiedBackdrops(row.items, i === 0 ? 8 : 4);
      } catch (_) {}
    })
  );
  if (rows.length === 0) throw kino.error("unavailable", "section: no rows for tab " + tab);
  const answer = { tabs: SECTION_TABS, tab, rows };
  const star = (rows[0].items || []).filter((it) => it.backdrop)[0];
  if (star) {
    answer.hero = { title: star.title, image: star.backdrop };
    if (star.overview) answer.hero.text = star.overview.slice(0, 300);
  }
  return answer;
}

export async function browse(ref, cursor) {
  const page = Math.max(1, parseInt(cursor, 10) || 1);
  ref = String(ref);
  let res;
  if (ref === "eps") {
    const d = await loadHome();
    return { items: dedupe((d.latestEpisodes || []).map(mediaFromEpisode).filter(Boolean)).slice(0, PAGE_LIMIT) };
  }
  if (ref === "serie") {
    res = await loadCatalog({}, page);
    res.items = res.raw.filter((m) => !isMovie(m)).map(toItem);
  } else {
    const p = await paramsFor(ref);
    if (!p) throw kino.error("unavailable", "browse: filter not supported " + ref);
    res = await loadCatalog(p, page);
  }
  return {
    items: dedupe(res.items).slice(0, PAGE_LIMIT),
    next: page < res.totalPages ? String(page + 1) : undefined,
  };
}

// ---------------------------------------------------------------------------------------------
// Pantalla propia (v1.8.0, capacidad "screen"): barra con logo y pestañas, banner con botones y
// filas con "Ver más". Solo la dibuja; los datos salen de las mismas filas que usa section().
// Una Kino sin "screen" ignora esto y sigue con section() como antes.

const SCR_ICON = "data:image/png;base64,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";
const SCR_MAX_SLIDES = 6;
const SCR_RAIL_ITEMS = 24;
const SCR_POLL_MS = 1200;
const scrMemo = new Map();

const scrCard = (it) => {
  const c = { id: it.id, ref: it.ref, title: it.title, kind: it.kind, poster: it.poster };
  if (it.year) c.year = it.year;
  return c;
};

async function scrLoadGenres() {
  // 1) Las primeras páginas de cada género (en paralelo).
  const lists = await Promise.all(
    GENEROS.map(async ([slug]) => {
      try {
        const p = await paramsFor("gen:" + slug);
        return p ? (await loadCatalog(p, 1)).items : [];
      } catch (e) {
        kino.log("animeav1 genre", slug, "failed:", e && e.message);
        return [];
      }
    })
  );
  // 2) Hasta 6 candidatos por género con imagen de fondo; se verifican todos juntos (sin repetir URL).
  const cands = lists.map((items) => items.filter((it) => it.backdrop).slice(0, 6));
  const urls = [...new Set(cands.flat().map((it) => it.backdrop))];
  const okUrl = new Set();
  await Promise.all(
    urls.map(async (u) => {
      const it = cands.flat().find((c) => c.backdrop === u);
      if (await hasBackdrop(it).catch(() => false)) okUrl.add(u);
    })
  );
  // 3) Cada género elige una imagen que no use otro género; si no hay, una repetida; si no, un póster.
  const used = new Set();
  const tiles = GENEROS.map(([slug, name], i) => {
    const good = cands[i].filter((it) => okUrl.has(it.backdrop));
    let image = "";
    const fresh = good.find((it) => !used.has(it.backdrop));
    if (fresh) image = fresh.backdrop;
    else if (good.length) image = good[0].backdrop;
    else {
      const withPoster = lists[i].find((it) => it.poster && !used.has(it.poster));
      if (withPoster) image = withPoster.poster;
    }
    if (image) used.add(image);
    return { slug, name, image };
  });
  if (!tiles.some((t) => t.image)) throw kino.error("unavailable", "screen: no genre images");
  const data = { slides: [], rails: [], tiles };
  scrMemo.set("generos", data);
  return data;
}

async function scrLoad(tab) {
  if (tab === "generos") return scrLoadGenres();
  const rowsRaw = await Promise.all(defsForTab(tab).map(buildRow));
  const rows = rowsRaw.filter(Boolean);
  await Promise.all(
    rows.map(async (row, i) => {
      try {
        row.items = await withVerifiedBackdrops(row.items, i === 0 ? 8 : 4);
      } catch (_) {}
    })
  );
  if (rows.length === 0) throw kino.error("unavailable", "screen: no rows for tab " + tab);
  const cands = [];
  const seen = new Set();
  for (const row of rows) {
    for (const it of row.items) {
      if (cands.length >= SCR_MAX_SLIDES * 3) break;
      if (seen.has(it.id) || !it.backdrop || !it.overview) continue;
      seen.add(it.id);
      cands.push(it);
    }
  }
  // Solo entran al banner los que tienen imagen de fondo de verdad (si no, sale negro).
  const okFlags = await Promise.all(cands.map((it) => hasBackdrop(it).catch(() => false)));
  const slides = [];
  cands.forEach((it, i) => {
    if (!okFlags[i] || slides.length >= SCR_MAX_SLIDES) return;
    const text = String(it.overview);
    slides.push({
      id: it.id,
      ref: it.ref,
      kind: it.kind,
      title: it.title,
      image: it.backdrop,
      text: text.length <= 160 ? text : text.slice(0, 159).trimEnd() + "\u2026",
    });
  });
  const rails = rows.map((r) => ({
    id: r.id,
    title: r.title,
    ref: r.ref,
    items: r.items.slice(0, tab === "generos" ? 10 : SCR_RAIL_ITEMS).map(scrCard),
  }));
  const data = { slides, rails };
  scrMemo.set(tab, data);
  return data;
}

const scrLogo = () => ({
  type: "Row",
  key: "logo",
  gap: 12,
  crossAxisAlignment: "center",
  children: [
    {
      type: "Image",
      key: "logoIcon",
      url: SCR_ICON,
      aspect: "1:1",
      fit: "contain",
      h: 32,
      width: 32,
      alt: "AnimeAV1",
      altEn: "AnimeAV1",
      fallback: { type: "Icon", name: "movie" },
    },
    { type: "Text", key: "logoText", text: "AnimeAV1", textEn: "AnimeAV1", style: "h4", bold: true },
  ],
});

const scrTabBar = (active) => ({
  type: "TabBar",
  key: "tabs",
  divider: false,
  value: active,
  onChanged: "tab",
  tabs: SECTION_TABS.map((t) => ({ value: t.id, label: t.label, labelEn: t.label })),
});

const scrSlide = (s) => {
  const toTitle = { go: { title: { ref: s.ref, kind: s.kind, id: s.id, title: s.title } } };
  const first =
    s.kind === "movie"
      ? { type: "ElevatedButton", key: "watch-" + s.id, labelText: "Ver película", labelTextEn: "Watch movie", icon: "play", onPressed: { go: { play: { ref: s.ref, kind: "movie", id: s.id, title: s.title } } } }
      : { type: "ElevatedButton", key: "watch-" + s.id, labelText: "Ver episodios", labelTextEn: "Episodes", icon: "play", onPressed: toTitle };
  return {
    type: "heroCard",
    key: "slide-" + s.id,
    h: { compact: 200, expanded: 240 },
    title: s.title,
    text: s.text,
    image: s.image,
    buttons: [first],
  };
};

const scrHero = (slides) =>
  slides.length === 1
    ? scrSlide(slides[0])
    : { type: "PageView", key: "hero" + slides.length, autoPlayMs: 6000, children: slides.map(scrSlide) };

const scrRail = (r) => ({
  type: "Column",
  key: "rail-" + String(r.id).replace(/[^A-Za-z0-9_-]/g, "_"),
  gap: 8,
  children: [
    {
      type: "Row",
      key: "rail-h-" + String(r.id).replace(/[^A-Za-z0-9_-]/g, "_"),
      crossAxisAlignment: "center",
      children: [
        { type: "Text", style: "h4", flex: 1, text: r.title, textEn: r.title },
        ...(r.ref
          ? [{ type: "TextButton", key: "more-" + String(r.id).replace(/[^A-Za-z0-9_-]/g, "_"), labelText: "Ver más", labelTextEn: "See more", onPressed: { go: { browse: { ref: r.ref, title: r.title } } } }]
          : []),
      ],
    },
    {
      type: "SingleChildScrollView",
      key: "rail-s-" + String(r.id).replace(/[^A-Za-z0-9_-]/g, "_"),
      direction: "horizontal",
      children: [
        {
          type: "Row",
          gap: 12,
          children: r.items.map((c) => ({ type: "titleCard", key: "c-" + r.id + "-" + c.id, size: "medium", item: c })),
        },
      ],
    },
  ],
});


// Top 10 (v1.8.3): números grandes propios (dibujados para este plugin) detrás del póster.
const SCR_RANK = [
  { w: 72, url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAJEAAADxBAMAAAA5AkhKAAAAMFBMVEUAAAAXFybJu//Ju/9waZLJu//Ju//Ju//Ju//Ju//Ju/8AAAAAAAAAAAAAAAAAAAAHRcHrAAAAEHRSTlMA//6B/wprTCTJtgAAAAAA8DxDDQAAAUNJREFUeNrt2r9qwlAUx/GTaNRO6uwiHYTO+hCFLn0JcSzdHRx8gz6ILoUuQkefIqvYP7SbCVrbsZHo4dxycCjf33RzQj7cfxkSrgghhIhExYtk+GR6qN5clotx8WJqgyR/Gep9qnfMQ2n05lqfbuyTkrVKpUqhfZHZqdWb0qfkM2ClttqMxyFrXtOk7xApL1Wqv80vEYnfLUz7WDF22+NISEhISEhISEhISP9Bqh5+oO0PPiQ+/tinyG10ezdp23Kb8a6b9Ogm5SO3/TS+9vobUsylsp/aIpLyBiMhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISHJuU4Ol9M/UU+DpdRldBP9uYZdetalnV3a6NKdXZrp0qtdym41KJkE7KcH5cB1dBVwclgkuV+cuDNYz4UQQo7mB6jrKBlx/qMMAAAAAElFTkSuQmCC" },
  { w: 98, url: "data:image/png;base64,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" },
  { w: 102, url: "data:image/png;base64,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" },
  { w: 115, url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAOYAAADyBAMAAACrA6QFAAAAMFBMVEXJu//Ju/+tod3Ju//Ju/9PSmo0MkolJDd0bJeNhLaDeqlBPlkAAAAXFybIuv5tZo/jA9NJAAAAEHRSTlOLF/9g0P////////8A//7/m+ARFAAABPpJREFUeNrtnc9ro0UYxz95uxcp7BIP62lhWehF2yIIilCk4HqUjfQYLPU/WPbiLRR0b4rrxVth8aLH7E2wh9wUVCheF8p7rQcbQ96mTdKNh7AVtu88ycw8Mwd5cuw76Sfzzfz4vPO+86bxO9lfBcY0pjGNacz/K/NGxHurR384j71z0k3BHH39s3B0sOWENoLnz+rjUj5+ov99PpCRrLb0mZuLCqypZ1ttLCxxol3PnYUlLtWzHS8scVO7r1QlMLntPH6aYEz49Ai47+73zQRjXx9gO+t4OyqB8cOszDbAR1nnlaoPDFtZmUUJrOxlZbYBfs06Z1dvA8OjUGbQeDvcBC4HUpEmcKxZz12A17O6yTza06wONnsaJzUhzA7AD+HMgDZUbQDDiVxIuQ09iBn3ApmbAO+SM9tqA5gMyZntDsAHec9XxrHR+jOrEmjsZ2XGR+vPHEeIUCAzSoQCme3YASGAGSVCYcxRlAiFMdsAP2Vdw5jP1mUk02+8HW4Co/MlSuqNt7sAP5Iz23m0razMWBEKYXYA3iDnOljVjXPMkHrOFMY9X2Ynerb27p/LiZBu/1SYrb2ZY6VoPbKtNoBxRc5sd5RarQ9TQYR8maMSaDzMymxrtVoPZl9lSvFiqoiQJ1NFhPyYOiLkNyYsL0J6Y4KOCHkxlUTIiymI0HkqpiBCB4l8SBKh9UT1nAHcr4+2lYjZAXhPK9qlmFUXmOxrRbsUUxChkGiXYgoidJCof1YlMK6PdisRUxCh8+1ETEGEDhKNfZIIbSViCiIUFu0SzD4w3Pa7ehzJnItQfbSHiZiCCL3YS8OURGiUaM6ePXU75mEipiBCF3tpmJIITRP5kLQitJ6IKYjQRZ8k60OSCE0TuaYgQuHRLmAKIhQercyURGiayOOlFaH1RMw33SJ00QcqfWbVdYvQ9GqQ0mVKK0KHAM/1mYIIXey9zEGXKYlQTLQSU1oR+ioiWokpiND4CTDoqjMlEZoAfKbfP6UVoaho3UxJhMZHMdG6mYUgQkUvJlo3sy2sCD2OitbJlEQoMlonUxKhyGidTOnS2OOr7qLqQ5IIzaN9ol7PGQuibaDO7AB8LkTbVmdKIhQdrYMpidBKbLQOpiBCfBkbbT1TEiGio61nSiJ0GR1tPVO6NBYfbS1TvDQWH20tUxKhSXy0tUzpPvTv4qOtY45KYOSIthcfbR1TEqFCIdoapnhp7BuFaGuYkgipRFvDlERIJdrrTPHSmEq015niPUI94KxE+/rnoy5wq/7/FreAwd3//vA3rt0xTa7uZr+2ve1Vpniz9Lf7S+/IaQrb2woPEaIXluXNX+TvUxKhIpD56va2YnkRmrfaoNeaxBTvEeoFM7+XmJIITcKZlwKz6gLTfWEaC2xFwrlDAfCh44zrn6bH7rWmUODG9Qy2XadNxx41Oxa2txXXMtC5R8hvXnmB7ZU2pjGNaUxjGtOYxjSmMY1pTGMa05jGrFs2bTR93j/rxz7z6CxRzc4E5jQRcyowG4mYDYG52krDbEvt9s8kyEEpMZ8lqegnXamvrH5x+y/1RnvnN63n90FxV+6fxzbeGtOYxjSmMY1pTGMa05j2jPOXn/ke2Z6hfLWecJo320Hg4RjmSuDhGOaCfcu7KZir8pN+n+s/sx4YvUXeZ9YDr90TWtD7ifrK4dqdI//fIGjY7+kY05jGNKYxFV//Ar6CibXCAPbLAAAAAElFTkSuQmCC" },
  { w: 110, url: "data:image/png;base64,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" },
  { w: 106, url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAANQAAADxBAMAAABBkYSuAAAAMFBMVEWrn9rJu//Ju/9RTW1waZLJu/81MkvJu/8kIzaDe6qQhrpBPlkAAAAXFybIuv7Ju//6AyfmAAAAEHRSTlP/oWD//y//0P////8A//4LMkeN1wAADItJREFUeNrtnG1sW+UVx3+5TurVYCthUE10GtaahBWlkxveSjdQKIKxToioHWIUyizCeButPDpgFIaQysro1smDVdu0FTzxurEyj3cQayMKFAYZd0Oj66v8hU0KUhvZrcPNC90H20lsn3Pvc68TpE25H1rHvr5/P+c5zznnOf/znKZ3+bQui1moWahZqFmoWahP4Wr2d3tog314zvUpwNmUaTt3jZ/vNvlxIht3rElVvVFYvDw1A6MKbXjXrn0vup92YzBjqM4uW3x/P+2D9nSqReiyMfV5+z/sm0ao4qUDLp9GX+qbNqjOV91FFN7x9WnSwM4x73sWb5sOtahCOuHRhwvd8ct46uBA01V35ybef88by3tUxa6Jl/nnHn2s6rP7uq6eeH3+1kahnJcr6ybft7y37uPH//J05cZbU41Bhb7dX371/GCveMd9fyiL8cjJdkMa+OMyUn75UhmJO95aUXpx/B0NjaoyUfNudJPOyu2l/8/LBIcKXVqSybw97j+4jFWYbwcW4JfMkNi2rGQ2FgSeK+c+AEbv91x725IAvJUOKsAH0gD5zQZuwlmSAxj+T7BROaXfuMbEIYXfBGBuOhjUrwH4XNrI+M+9BYD7AwnQWQgwVjB1nn/vAVibCjCq0qD6MPbTHsPSoUJxgKNpY6i5vQBWwj/UF1NAfpWPgGoLQHiBf6hFAJ0ZH1CRWwBe8w1VtAGu9xWQ3gYQTfqF+irA0ZQvqHAvwE6fUCWlWIW/awtAPuEPqmADxYxPqEgSiCb8LeHuIWBHwu9uY/xEoOmAr1HFgXzO98bmkziQ9yXAog0c1+sbqiULRNN+oM4EuCbAfm1eRSTGUGcD+XQAqLlx4DofUKF+4LhA29AE0JIwh8oDPBMI6rdA2AfUuUB+KBDUGECvOVQcaO4NBBXOapMlQoVsYGHAnIENHDOGylfmN8j1XW1lWepUZQJCjQP0m0IlgFDQpEu4H3jfFKoXOC1wgicNFAyhnBTQExjqAUUvLG1pqFDFmxcsbluw60rX7bXksyR/1T0Eo0eUB61+rmJY71cW3ug8eatlKVoxru2kKkgMXp5VHEkcGDIT4BBwqvv+ECBym/JzemQVtBRbIU/V8Papf32U0qGKRlAFXSuW1ltx4VomT4AAdQwYE6f8kZpgoyWlqmCLkQZ2D8HRETGRVBvXyLd98lkgZhuMKiH/KBguIbWf3dYWPr1k79KqCU+apLOGgA4pK3BTFmDxKwzAU81jQEye0niu5Eu8RhWyFQ8yak/Nxu0NAZylquCQAVRRc1ZNOeDIRC7uoL7Sh0QBWqK/yae02H/55H17gFhac0LrDKCOaQnJHqAwxbS9o/rqlLiGLdEFSz7A6QEemrrtSGixUV4UbT1UEohIqwVgm4EBkr8uQdlK0B0BnCrXcCMwR3roiCgYS1QfabkkgdFq7QeGaYBUsmVvQwqozgSHNBU8ZrZrDJ0CPCzMdlu9b30mBSdITz0EhY88oYpdkBdWZnF+vQ1d4ZLUrIdqlgYfEWKrOUDhYPV7rS4z02QWB0quYVj4+tsuUFFvqCgQFr66Xfj6Oy5Q53pDaUY0C2yuXWr6FqJg4ESSQIfw3VagLrZ7X4U6z/Z2jZpS9U9Vg9DKw3N2A8WwcvepLxqQSkMuQXRZXp2nHCgvkXCJRr2gzoi9aMpfCcbCyQEZG3BW7D5QQ6Nu2L41iGFKyk5oHHBs4Ecv76778Ic7Lkr4J2tDKdmwN5WWW+hbu1BY1K1+R1VUcgEtQBOhS3cFZ1EtKbJQjMUE8SOzqH0ByNoIGkPnSrt5YdVa9mIXFB3hvmrT+vlzCt0dvaM/G2h79dCkll6Y8QN1dJEM9fN7pvzxwttTgjdn3RuVUN6dKms2dqKTKb9zMudMnaRfOCvKLGr0337mao6Sspj8uY/tqRVTeOuW8vI4fqUPqLAH0ZRftVx4d1WFRX3PB3+l7XjKWpFfvUVW9a1lrI3+lD2uj2mNqmNlLBcRWoIJ1HJB8JKLfH5Vyi28ZkwqadraCnDShS6z2LIkDhDd4EeAGSW2HdtkwmzekPABpSVt+zxSrHOXAYQ3+IBSEjreXOCTcbdhWYYjgvwmT+fX8o4bBWhec9ZpQJs1J10oQPO5MuICN7pQgMajMuMC5yYBXm4IKneT2X0bdW7YMguYGDOkfeZmgXC8kVF9wVTQ3QBvNgJ1pinUZ+LA8QkDKG3yM6ZQLSs05+DPiZhc67RN3vSXjUb6lcdaqm8KfP0DCCc/lWLYlRP/zDhUJC4Xn8xEiW9SJlFnAupmmUSdCagxDHO3jV/hrLiyZqQc264MbeahbhbJshmBcsQE8oxAReKSXvgIznxcPVJSaGaq9HskvlaCynmED88uaAst2HWFyy3LpL2nJfDHrlfx2Z9cfYjYoeUvnZp252sbFeATX5koVR5cl3TddKQbgxreNEW6sUe0cYXjwv7JEmIIPSPgLK2ax9jtuPD4Qw2N6oacYUY1YzAqd/FlTTOqvUJOwtJ38/XXX+veiSV0bS80MKoyWey0f6+t7doShcpuxTQZJH7cCIHvZEuJpFcYYD3hhTYQuSJjSiv5CM6cLMCRSspq9xMJ0NL6xwRqy8dcjQA46ycUK/w+wH7x3pAQXlhKxCNcawGWTAnq9/UAEdEPhA1zTC5uvFCV934Q5DqiUtyf9LYWip3NAQ9VrcuYDiVkdsydSBigOpk/3gN8oFomgxyTozqGQqr+bpFDJVtvBC0hAmlRw+PaVfi6Hw7VEjT6Y7Tc2S8FnZZpfMOKnyY0VqlWscNpzefc462BTXgVatYpbCtmUZc0KnGiR3PSUmh1SYzWbuEtQfpiCcAnag40GVAtIpWViURgeUvUJUtg4SO8HQmezpBIpbTvSDqHmSOyjHWK/+VDvK2uxhrTPJHJutJ0KqRa1sCjygD7lBvrMwTJRqDeriuBYYJCrX+yrSl8rt5nWdLaadKmxJYMeCaosjdpcyJF/CS1XPk99b9BVPaiplO2xI0ngs5VFIhlFQEWpbLPFGaxpCUWbktQ1wixcYuYdqnMVauXABOKZWoW6tSvV4OelIlhanUrR68mcUK9atAjWAN5VPu0/W31KZV8CnheNfeeGphR1jBJIFq1XlarntkRPqmvuz26SKn7Hj+xhqbvGEcrES/OB+dDr1E1aWHkGEB0sgbb2QxwCloZ2Ih3MawWRpaOp931eHm2nStSoJElY4J5a5a3AaIT/w0Ad3140SUZil2rbYBRObqICTt8oQgiYSvOsTmeK/dkOAzldgPtcj4lma3feluyTdknPqCer8zbOjm+2RvK1rSdaJ3BGnApG8t4Q+3Ujx6cWRNHFBWrPpqjvpzMkhU1JoeCkTurxacdox3FbFRRlx3uN6di5VdrHF5YqhAUoMYTLvHZ97dMfDJvsxpGPydFDc2K+uzR9p2ruPXs62K5E5q7XU7MZ5MQHWz09IvRtTgHX84aBNI7K2chg15OTnKvlpZN628ASt72SVDhdINQfxRLVNWt3AcNQP1N1DdLSw6NNwDVL6Q4FKidQCwZGGk4J8Z3luZtsBuaKqMjKRV78UFDU3XEEIqeRibLyYiF3wpUHxBLBYQaAanwW4Fqngwl/F9rlZmWocIJz8yWLj9bniotmZADWoKp+0iO2qMXrlCvg3sRvn7dDbU5Xtcj/6E/pQI6kuJ88TiFPqrxbFAJbobqU0aeiZ8HAX7vH2n0aU1+KlQMYMS/f/w4J+TI3aHGe4DYnb6hzlPlpzdzOboI+cQNnp0ghDONrkm6WFr9jstMnQEwbPvLB47nAE73B/VkDuBr+OyGU+r6dPI//dikJTngyKDfLGekB+Bfad+08VJ89/gpDUs+0So7+pPRLIVH7rZEZR9nHKU5SyfV3W+auERlX5AzhPpBDqCwLQjUvgRArMvMZqws7Uu+QaCGVuXWY55dugC2XQsu6ueVZy8pIYOd3khPlJCc9QTsc1ZpSHfSXi+km7x7+3l0b+sYN+nexoEz8BKfJ1Gxr6dSB3Oli+XrKyO5ic+bE/ldOV0Qe0Et8Hn8rEpfv4tTDfUPnOxUmH92r/Co4pqnDZswendF7Jj0Wfn27surco+jP53SFvHeVQ23leyY6h/zpy09vOGZjl6eOjjQdtXaKZbk3k124x0sO0x8sVdPRDOqbF+ztye51xPJsDOs1kAVtyOTwQjAvX929fyF81+czn63nR27tY8MW8P6aK278Q0RrP2SNdPeMHg94a7xmt9fWLz8FWaiYTCwcNGxoetuJ0hz4qbZBvezULNQs1CzUP9nUP8FKmdvAnfsoBsAAAAASUVORK5CYII=" },
  { w: 94, url: "data:image/png;base64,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" },
  { w: 106, url: "data:image/png;base64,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" },
  { w: 102, url: "data:image/png;base64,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" },
  { w: 158, url: "data:image/png;base64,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" },
];

const scrTop = (r) => {
  const cells = r.items.slice(0, SCR_RANK.length).map((c, i) => {
    const art = SCR_RANK[i];
    const left = Math.round(art.w * 0.55);
    const posterW = 107;
    const kids = [];
    if (c.poster) {
      kids.push({
        type: "Image", key: "top-img-" + i, url: c.poster, aspect: "2:3", fit: "cover", h: 160, radius: "medium", alt: c.title, altEn: c.title,
        positioned: { left, top: 0, width: posterW, height: 160 },
      });
    }
    kids.push({
      type: "Image", key: "top-num-" + i, url: art.url, aspect: art.w + ":120", fit: "contain", h: 120, alt: String(i + 1), altEn: String(i + 1),
      positioned: { left: 0, bottom: 0, width: art.w, height: 120 },
    });
    return {
      type: "Stack", key: "top-" + i + "-" + c.id, w: [160, 200, 240, 320].find((x) => x >= left + posterW) || 320, h: 160,
      onTap: { go: { title: { ref: c.ref, kind: c.kind, id: c.id, title: c.title } } },
      children: kids,
    };
  });
  return {
    type: "Column", key: "top10", gap: 8,
    children: [
      { type: "Text", key: "top10-title", style: "h4", text: "Top 10 en AnimeAV1", textEn: "Top 10 on AnimeAV1" },
      { type: "SingleChildScrollView", key: "top10-scroll", direction: "horizontal", children: [{ type: "Row", gap: 8, children: cells }] },
    ],
  };
};


// Géneros (v1.8.4): cuadrícula de recuadros con una portada por género; al tocar abre la lista del género.
const SCR_GENRE_BG = {
  "accion": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAWklEQVR42q3SQQrAMAgEwNR35a35qW4vQUKTqgu5iIeBFdZn9K6AAQr4sk9fhNIGCKVnQl3belJFq59U1L8JQaxQ+pAQ629CqqvFrUAonRd3eA1KR8Vdeo3WXq7c981OC1uDAAAAAElFTkSuQmCC",
  "aventura": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAZUlEQVR42pXRwQ2AMAwDQMhcrMRKbGqbBxW00FLnl0gnJZbXY99AkQIFlYGvuVojpUlFSkOKlCYVKY37JVPzCe1p6Lpg60+GmW4zGNorrtLUtLhWlwu+/i2up8fFDTTVLW6sweUEGmr4OqcqdGkAAAAASUVORK5CYII=",
  "comedia": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAY0lEQVR42pXSsQ2AMAxEUfBcTMgQbHrfFAlRBAjOnYtX+Eu3HvsmElLKfpA87mGipCGjpEVGScN4ydPqL9maHm1rkVHSLw3f+t7wqzU3OJrRYGq1Bl9P0Z6Wri2ZmrYlX4vlBLxn996J3X8jAAAAAElFTkSuQmCC",
  "drama": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAX0lEQVR42pXSSwqAMAyEYc25ejWv4k1n4sJShObhbEoWH/zQ5LzGTQeddHyG/Z2DSZpOk/Qq/NVvQdBwmKSLQqyZFFIdFiq9FxrdLA5R3CSdLg7laQg6+FZIp9FqHngA5XL4AvQUK1QAAAAASUVORK5CYII=",
  "fantasia": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAXklEQVR42rXSsRGAMAxDUfBcjJO52NT6KRwgpVXQ5Fy8O1kXn+O6IYUg9Q0Syfa+Q1haKCzNk9DVlWBokWFpUFh6JfQ11aGv6x8MXSsZukobeiX0tfbS/dPQj6fBkRM3GPhTpXFrqwAAAABJRU5ErkJggg==",
  "ciencia-ficcion": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAZElEQVR42pXSwQ3AIAwDwDZzdcWu0E1t9xFAPADFvyg6KbLhft5PhEgBbSAETsuc2zIsLTIsLSAsnRcMnRkM3S+UdWYw9JShpnuGsh61VnV/uLIeX6OqD7Wu9a7WrV7WetIX8QO2LffWtV78pgAAAABJRU5ErkJggg==",
  "romance": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAZElEQVR42pXSUQ6AIAwDUN25vJJX8qZt/UCFIIHub0teAk23X8cJkSJESGVgP9c1UppipDSkSGmKkdL4vmRqNqEtDSlS+p9hobsMa20WVzXfDK5+XvD1vLiBnhQ31iy35GtsvAEZ/fg6deiBogAAAABJRU5ErkJggg==",
  "shounen": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAXUlEQVR42pXSwQ2AMAxDUchcLMJybBp/LiBVpaXxJZc8yVKc/TqPBImEFOrmZxWWFoSln4S6FoSlE8LSUpdQOEBYukmo6TehrKvFtSAsvS5u8BqW/ituqKfFzXSy3Vp4+HfAdRtMAAAAAElFTkSuQmCC",
  "misterio": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAX0lEQVR42pXSOwrAMAwE0UTnSplz5qbaSWEbQvBvG6PiwSDk87ofSBDKOnRf1SEsDQpLQ4alS8HQZQdDjwsaZsPSvcJUo19hpT+H29PtcNu6FbY1KCw9Pdzgj4WlD/IFoJj4upqafgUAAAAASUVORK5CYII=",
  "terror": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAY0lEQVR42pXR0QmAMBADUL25HMEZ3TSJH6dFamkvP6WFV0LIfh0nJIqQIPE52d3fJ8PSlMLSkMLSzA91DTEs3RKqGq10UQ86zHUmGHo43Ez/h1vobri1/pYu6TZcVWeCobHpBoNm+J9B/L4BAAAAAElFTkSuQmCC",
  "deportes": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAX0lEQVR42pXSsQ2AMAxEUfBcjMJsbOr7VI4iBRO7uepJv7nzem4cJBxcKNkw1tJI1tJRKGska2kca+m8kOikkOuvwq9eCjuNz4WCRqNQ01EoazR/qaDx8aWa3hUWfbheUTP4bddG2d0AAAAASUVORK5CYII=",
  "slice-of-life": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAY0lEQVR42pXSUQ6AIAwDUN25vJ7X8KZt/UAU4WPrD4HkJV069uM6BYoUKOC5/E4I3zMsLTIsLSAsLTIsLbwj1XRLMPSakOgpIddjQkn3Wsu6Lc7Q/WuU9Vproqdacz0mlPQG3M929+/ZXRpGAAAAAElFTkSuQmCC",
};

const SCR_SCRIM = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR42mNkYGCYxoAHMDEQAMNDAQChoACmoK2AMQAAAABJRU5ErkJggg==";

const scrGenreTile = (t, tv) => {
  const h = tv ? 120 : 96;
  return {
    type: "Stack",
    key: "g-" + t.slug,
    h,
    radius: "medium",
    background: "surface",
    onTap: { go: { browse: { ref: "gen:" + t.slug, title: t.name } } },
    children: [
      { type: "Image", key: "g-img-" + t.slug, url: t.image || SCR_GENRE_BG[t.slug] || SCR_SCRIM, fit: "cover", h, alt: t.name, altEn: t.name, positioned: { top: 0, left: 0, right: 0, bottom: 0 } },
      ...(t.image ? [{ type: "Image", key: "g-dim-" + t.slug, url: SCR_SCRIM, fit: "cover", h, alt: "", positioned: { top: 0, left: 0, right: 0, bottom: 0 } }] : []),
      {
        type: "Column",
        key: "g-txt-" + t.slug,
        positioned: { top: 0, left: 8, right: 8, bottom: 0 },
        mainAxisAlignment: "center",
        crossAxisAlignment: "center",
        children: [{ type: "Text", key: "g-name-" + t.slug, text: t.name, textEn: t.name, style: "h4", bold: true, maxLines: 2, textAlign: "center" }],
      },
    ],
  };
};

const scrGenreGrid = (tiles, tv) => ({ type: "GridView", key: "genres", columns: tv ? 4 : 2, gap: 12, children: tiles.map((t) => scrGenreTile(t, tv)) });

const scrSkeleton = () => [
  { type: "Skeleton", key: "heroSkeleton", shape: "block", height: { compact: 200, expanded: 320 } },
  ...[1, 2].map((n) => ({
    type: "Column",
    key: "skel" + n,
    gap: 8,
    children: [
      { type: "Skeleton", shape: "line", width: 120 },
      { type: "Row", gap: 12, children: [1, 2, 3, 4].map((i) => ({ type: "Skeleton", shape: "card", key: "sk" + n + "c" + i, flex: 1 })) },
    ],
  })),
];

const scrBack = () => ({ type: "IconButton", key: "back", icon: "arrow_back", labelText: "Atrás", labelTextEn: "Back", tooltip: "Atrás", tooltipEn: "Back", onPressed: "back" });

const scrGear = () => ({ type: "IconButton", key: "settingsButton", icon: "settings", labelText: "Ajustes", labelTextEn: "Settings", tooltip: "Ajustes", tooltipEn: "Settings", onPressed: { event: "go", arg: "settings" } });

const scrSearchGo = { go: { searchScreen: true } };

function scrSettingsView() {
  return {
    type: "Scaffold",
    appBar: { type: "AppBar", mergeWithKinoBar: true, dense: true, divider: false, leading: scrBack(), title: scrLogo() },
    body: { type: "SingleChildScrollView", key: "settings-page", children: [{ type: "Column", padding: { compact: 12, expanded: 24 }, gap: 16, children: [{ type: "settings", key: "form" }] }] },
  };
}

function scrView(ctx) {
  if (ctx && ctx.route && ctx.route.name === "settings") return scrSettingsView();
  const st = ctx && ctx.state && typeof ctx.state === "object" ? ctx.state : {};
  const tab = SECTION_TABS.some((t) => t.id === st.tab) ? st.tab : "inicio";
  const tv = !!ctx && ctx.device === "tv";
  const data = scrMemo.get(tab) || null;
  const failed = !!(st.failed && st.failed[tab]);
  const body = [];
  let banner = null;
  if (tab === "generos") {
    const tiles = data && data.tiles ? data.tiles : GENEROS.map(([slug, name]) => ({ slug, name, image: "" }));
    body.push(scrGenreGrid(tiles, tv));
  } else if (data) {
    if (data.slides.length > 0) banner = scrHero(data.slides);
    const topRail = tab === "inicio" ? data.rails.find((r) => r.id === "ord" && r.items.filter((c) => c.poster).length >= 5) : null;
    if (topRail) body.push(scrTop(topRail));
    for (const r of data.rails) if (r !== topRail) body.push(scrRail(r));
  } else if (failed) {
    body.push({
      type: "MaterialBanner",
      key: "loadFailed",
      role: "error",
      text: "No se pudo cargar. Revisa tu internet.",
      textEn: "Could not load. Check your connection.",
      action: { label: "Reintentar", labelEn: "Retry", onTap: "retry" },
    });
  } else {
    const sk = scrSkeleton();
    banner = sk.shift();
    body.push(...sk);
  }
  return {
    type: "Scaffold",
    appBar: {
      type: "AppBar",
      mergeWithKinoBar: true,
      dense: true,
      divider: false,
      leading: { type: "IconButton", key: "close", icon: "arrow_back", labelText: "Atrás", labelTextEn: "Back", tooltip: "Atrás", tooltipEn: "Back", onPressed: { go: { close: true } } },
      actions: tv
        ? [{ type: "IconButton", key: "searchButton", icon: "search", labelText: "Buscar", labelTextEn: "Search", tooltip: "Buscar", tooltipEn: "Search", onPressed: scrSearchGo }, scrGear()]
        : [scrGear()],
      title: tv ? { type: "Row", key: "titleRow", gap: 24, crossAxisAlignment: "center", children: [scrLogo(), scrTabBar(tab)] } : scrLogo(),
    },
    ...(tv ? {} : { floatingActionButton: { type: "FloatingActionButton", key: "searchFab", icon: "search", tooltip: "Buscar", tooltipEn: "Search", onPressed: scrSearchGo } }),
    body: {
      type: "Column",
      key: "page",
      children: [
        ...(tv ? [] : [{ type: "Column", key: "tabsRow", padding: { compact: 0, expanded: 24 }, children: [scrTabBar(tab)] }]),
        {
          type: "SingleChildScrollView",
          key: "browse-" + tab,
          flex: 1,
          children: [...(banner ? [banner] : []), { type: "Column", padding: { compact: 12, expanded: 24 }, gap: 16, children: body }],
        },
      ],
    },
    ...(!data && !failed ? { every: { ms: SCR_POLL_MS, event: "tick" } } : {}),
  };
}

const scrEvents = {
  tab({ value, arg }) {
    const tab = SECTION_TABS.some((t) => t.id === value) ? value : SECTION_TABS.some((t) => t.id === arg) ? arg : null;
    return tab ? { state: { tab } } : null;
  },
  async tick({ state }) {
    const tab = SECTION_TABS.some((t) => t.id === state.tab) ? state.tab : "inicio";
    if (scrMemo.has(tab)) return { state: { v: Date.now() } };
    const failed = Object.assign({}, state.failed || {});
    try {
      await scrLoad(tab);
      delete failed[tab];
    } catch (e) {
      kino.log("animeav1 screen", tab, "failed:", e && e.message);
      failed[tab] = true;
    }
    return { state: { failed, v: Date.now() } };
  },
  go({ arg }) {
    return arg === "settings" ? { route: { push: "settings" } } : null;
  },
  back() {
    return { route: { pop: true } };
  },
  retry({ state }) {
    const tab = SECTION_TABS.some((t) => t.id === state.tab) ? state.tab : "inicio";
    const failed = Object.assign({}, state.failed || {});
    delete failed[tab];
    scrMemo.delete(tab);
    return { state: { failed } };
  },
};

export async function screen(ctx) {
  await null;
  return scrView(ctx && typeof ctx === "object" ? ctx : {});
}

export async function screenEvent(ev) {
  await null;
  const e = ev && typeof ev === "object" ? ev : {};
  const h = Object.prototype.hasOwnProperty.call(scrEvents, e.name) ? scrEvents[e.name] : null;
  return h ? (await h({ ...e, state: e.state || {} })) ?? null : null;
}
