// Shared server helpers: Supabase reads (public, read-only key) and the site's canonical address.
const SB_URL = "https://crlbkiodcguweckdmexc.supabase.co";
const SB_KEY = "sb_publishable_L10DVFZwuiE3fd9puJ0Eqw_kjpTqua-";
let cache = { t: 0, data: null };

async function get(path) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } });
  if (!r.ok) throw new Error(`Supabase ${r.status} on ${path}`);
  return r.json();
}

// [publishers, series, issues, releases] — cached briefly per warm function instance
async function loadAll() {
  if (cache.data && Date.now() - cache.t < 60_000) return cache.data;
  const today = new Date(); today.setUTCDate(today.getUTCDate() - 7);
  const since = today.toISOString().slice(0, 10);
  const [pubs, series, issues, releases] = await Promise.all([
    get("publishers?select=*&order=name"),
    get("series?select=*"),
    get("issues?select=*&status=eq.published&order=published_at.asc"),
    get(`releases?select=*&release_date=gte.${since}&order=release_date.asc,title.asc&limit=2000`).catch(() => []),
  ]);
  cache = { t: Date.now(), data: [pubs, series, issues, releases] };
  return cache.data;
}

function siteUrl(req) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/$/, "");
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const proto = req.headers["x-forwarded-proto"] || "https";
  return `${proto}://${host}`;
}

module.exports = { loadAll, siteUrl };
