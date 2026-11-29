// Daily job: pulls upcoming comic releases from Comic Vine into the `releases` table.
// Keeps only publishers that exist on Meanwhile, and links issues to Meanwhile series by name.
const CV = "https://comicvine.gamespot.com/api";
const UA = "Meanwhile comic recaps release calendar";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const norm = (s: string) => (s || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
const pubNorm = (s: string) => norm(s).replace(/(comics|comic|publishing|studios|studio|press|entertainment)$/g, "");
const day = (d: Date) => d.toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function db(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`db ${r.status} ${await r.text()}`);
  return r.status === 204 || r.status === 201 ? null : r.json();
}
async function cv(resource: string, params: Record<string, string>, key: string) {
  const q = new URLSearchParams({ api_key: key, format: "json", ...params });
  const r = await fetch(`${CV}/${resource}/?${q}`, { headers: { "User-Agent": UA } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`comicvine ${r.status}: ${j.error || "no details"}`);
  if (j.status_code !== 1) throw new Error(`comicvine: ${j.error}`);
  await sleep(1000); // stay well under Comic Vine's rate limits
  return j;
}

Deno.serve(async (req) => {
  const key = (Deno.env.get("COMICVINE_KEY") || "").trim();
  if (!key) return Response.json({ ok: false, reason: "COMICVINE_KEY not set yet" });
  // public endpoint, so it runs at most once every 6 hours no matter who calls it
  const state: any[] = await db("sync_state?select=last_run&key=eq.releases");
  if (state[0] && Date.now() - new Date(state[0].last_run).getTime() < 6 * 3600_000) return Response.json({ ok: true, skipped: "ran recently" });
  await db("sync_state", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify([{ key: "releases", last_run: new Date().toISOString() }]) });

  try { return await run(key); } catch (e) {
    await db("sync_state?key=eq.releases", { method: "DELETE" }).catch(() => {}); // let the next run try again
    return Response.json({ ok: false, error: String(e.message || e) }, { status: 502 });
  }
});

async function run(key: string) {
  const from = new Date(); from.setUTCDate(from.getUTCDate() - 7);
  const to = new Date(); to.setUTCDate(to.getUTCDate() + 28);
  const started = Date.now(), budget = () => Date.now() - started < 100_000; // edge functions have a time limit

  // 1. issues with a store date in the window
  const issues: any[] = [];
  for (let offset = 0; offset < 6000; offset += 100) {
    const j = await cv("issues", { filter: `store_date:${day(from)}|${day(to)}`, field_list: "id,name,issue_number,store_date,volume,image,site_detail_url", sort: "store_date:asc", limit: "100", offset: String(offset) }, key);
    issues.push(...j.results);
    if (offset + 100 >= j.number_of_total_results || !budget()) break;
  }

  // 2. publisher for each volume (cached)
  const volIds = [...new Set(issues.map((i) => i.volume?.id).filter(Boolean))];
  const cached: any[] = volIds.length ? await db(`cv_volumes?select=id,name,publisher&id=in.(${volIds.join(",")})`) : [];
  const vols = new Map(cached.map((v) => [v.id, v]));
  const missing = volIds.filter((id) => !vols.has(id));
  for (let k = 0; k < missing.length && budget(); k += 100) {
    const chunk = missing.slice(k, k + 100);
    const j = await cv("volumes", { filter: `id:${chunk.join("|")}`, field_list: "id,name,publisher,start_year", limit: "100" }, key);
    const rows = [...new Map(j.results.map((v: any) => [v.id, v])).values()].map((v: any) => ({ id: v.id, name: v.name, publisher: v.publisher?.name || null, start_year: +v.start_year || null }));
    rows.forEach((v: any) => vols.set(v.id, v));
    if (rows.length) await db("cv_volumes", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(rows) });
  }

  // 3. match to Meanwhile publishers and series
  const pubs: any[] = await db("publishers?select=id,name");
  const series: any[] = await db("series?select=id,title,publisher_id");
  const pubBy = new Map(pubs.map((p) => [pubNorm(p.name), p.id]));
  const seriesBy = new Map(series.map((s) => [s.publisher_id + ":" + norm(s.title), s.id]));

  const seen = new Set<string>();
  const rows = issues.flatMap((i) => {
    if (seen.has(String(i.id))) return []; // Comic Vine can repeat an issue across pages
    seen.add(String(i.id));
    const v = vols.get(i.volume?.id);
    const publisher_id = v && pubBy.get(pubNorm(v.publisher || ""));
    if (!publisher_id || !i.store_date) return [];
    return [{
      id: "cv-" + i.id, release_date: i.store_date, title: v.name || i.volume?.name, number: i.issue_number || null,
      name: i.name || null, publisher: v.publisher, publisher_id,
      series_id: seriesBy.get(publisher_id + ":" + norm(v.name || "")) || null,
      cover_url: i.image?.medium_url || i.image?.small_url || null, source_url: i.site_detail_url || null, updated_at: new Date().toISOString(),
    }];
  });
  for (let k = 0; k < rows.length; k += 500) {
    await db("releases", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(rows.slice(k, k + 500)) });
  }
  // 4. tidy up old entries
  const old = new Date(); old.setUTCDate(old.getUTCDate() - 30);
  await db(`releases?release_date=lt.${day(old)}`, { method: "DELETE" });

  return Response.json({ ok: true, fetched: issues.length, kept: rows.length, linked: rows.filter((r) => r.series_id).length });
}
