// Hourly job: fills the `releases` table with new and upcoming comics.
// Main source: the Grand Comics Database (comics.org, CC BY-SA 4.0), which lists this week's comics before Wednesday.
// Comic Vine (optional, COMICVINE_KEY) adds covers and any comics GCD doesn't have yet.
// Keeps only publishers that exist on Meanwhile, and links issues to Meanwhile series by name.
const GCD = "https://www.comics.org/api";
const CV = "https://comicvine.gamespot.com/api";
const UA = "Meanwhile comic recaps release calendar";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const norm = (s: string) => (s || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
// "Marvel Worldwide, Inc." -> "marvel", "Dark Horse Comics LLC" -> "darkhorse", "BOOM! Studios" -> "boom"
const GENERIC = new Set(["comics", "comic", "publishing", "publications", "studios", "studio", "press", "entertainment", "inc", "llc", "worldwide", "group", "co", "the", "books"]);
const ALIAS: Record<string, string> = { onilionforge: "oni", ideaanddesignworks: "idw" };
const pubCore = (s: string) => {
  const c = (s || "").split(",")[0].toLowerCase().replace(/&/g, " and ").replace(/[.!']/g, "").split(/[^a-z0-9]+/).filter((w) => w && !GENERIC.has(w)).join("");
  return ALIAS[c] || c;
};
const day = (d: Date) => d.toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isoWeek = (d0: Date) => {
  const d = new Date(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const y = d.getUTCFullYear();
  return { y, w: Math.ceil(((d.getTime() - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7) };
};

async function db(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`db ${r.status} ${await r.text()}`);
  return r.status === 204 || r.status === 201 ? null : r.json();
}
const upsert = async (table: string, rows: any[]) => {
  for (let k = 0; k < rows.length; k += 500) await db(table, { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(rows.slice(k, k + 500)) });
};
class Throttled extends Error {}
let gcdCalls = 0;
const GCD_MAX = 40; // per run; GCD is volunteer-run and rate-limits busy clients
async function gcd(url: string) {
  if (gcdCalls++ >= GCD_MAX) throw new Throttled("run limit");
  await sleep(1500);
  const r = await fetch(url.includes("format=") ? url : url + (url.includes("?") ? "&" : "?") + "format=json", { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (r.status === 429) throw new Throttled("429");
  if (!r.ok) throw new Error(`gcd ${r.status} ${url}`);
  return r.json();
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

Deno.serve(async () => {
  // public endpoint, so it runs at most once an hour no matter who calls it
  const state: any[] = await db("sync_state?select=last_run&key=eq.releases");
  if (state[0] && Date.now() - new Date(state[0].last_run).getTime() < 55 * 60_000) return Response.json({ ok: true, skipped: "ran recently" });
  await db("sync_state", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify([{ key: "releases", last_run: new Date().toISOString() }]) });
  try { return await run(); } catch (e) {
    await db("sync_state?key=eq.releases", { method: "DELETE" }).catch(() => {}); // let the next run try again
    return Response.json({ ok: false, error: String((e as Error).message || e) }, { status: 502 });
  }
});

async function run() {
  const runStart = new Date().toISOString();
  gcdCalls = 0; // the function can be reused between runs
  const started = Date.now(), budget = () => Date.now() - started < 110_000; // edge functions have a time limit
  const from = new Date(); from.setUTCDate(from.getUTCDate() - 7);
  const to = new Date(); to.setUTCDate(to.getUTCDate() + 21);

  const pubs: any[] = await db("publishers?select=id,name");
  const series: any[] = await db("series?select=id,title,publisher_id");
  const pubBy = new Map(pubs.map((p) => [pubCore(p.name), p.id]));
  const seriesBy = new Map(series.map((s) => [s.publisher_id + ":" + norm(s.title), s.id]));
  const out = new Map<string, any>(); // "publisher:title:number" -> release row
  const keyOf = (pid: string, title: string, num: string | null) => `${pid}:${norm(title)}:${norm(num || "")}`;
  const stats: Record<string, any> = {};

  // 1. GCD: every main (non-variant) issue on sale in each week of the window
  // (this week onward; earlier weeks were filled in by earlier runs and are kept)
  // the site's weeks start on Sunday; GCD's run Monday-Sunday, so look each week up by its Wednesday
  const weekFrom = new Date(); weekFrom.setUTCDate(weekFrom.getUTCDate() - weekFrom.getUTCDay()); // Sunday
  const weeks = new Map<string, { y: number; w: number }>();
  for (const d = new Date(weekFrom); d <= to; d.setUTCDate(d.getUTCDate() + 7)) { const wed = new Date(d); wed.setUTCDate(wed.getUTCDate() + 3); const k = isoWeek(wed); weeks.set(`${k.y}-${k.w}`, k); }
  const listed: any[] = [];
  let complete = true;
  try {
    for (const { y, w } of weeks.values()) {
      let url: string | null = `${GCD}/issue/on_sale_weekly/${y}/week/${w}/`;
      while (url && budget()) { const j = await gcd(url); listed.push(...j.results.filter((i: any) => !i.variant_of)); url = j.next; }
    }
  } catch (e) { if (!(e instanceof Throttled)) throw e; complete = false; if (e.message === "429") gcdCalls = GCD_MAX; }
  const listMs = Date.now() - started;
  const gid = (u: string) => Number(u.match(/issue\/(\d+)/)?.[1]);
  const ids = [...new Set(listed.map((i) => gid(i.api_url)).filter(Boolean))];

  // 2. issue details (publisher, exact date, cover), cached; re-checked every 2 days while the cover is missing
  const cache = new Map<number, any>();
  for (let k = 0; k < ids.length; k += 200) {
    const got: any[] = await db(`gcd_issues?select=*&id=in.(${ids.slice(k, k + 200).join(",")})`);
    got.forEach((r) => cache.set(r.id, r));
  }
  const stale = (r: any) => !r || (!r.cover && Date.now() - new Date(r.fetched_at).getTime() > 2 * 864e5);
  const todo = ids.filter((id) => stale(cache.get(id)));
  let fetched = 0;
  for (let k = 0; k < todo.length && budget() && gcdCalls < GCD_MAX; k += 2) {
    let hit429 = false;
    const batch = await Promise.all(todo.slice(k, k + 2).map((id) => gcd(`${GCD}/issue/${id}/`).then((j) => ({
      id, series_name: (j.series_name || "").replace(/\s*\(\d{4} series\)\s*$/, ""), number: j.number && !j.number.startsWith("[") ? j.number : null,
      title: j.title || null, on_sale_date: /^\d{4}-\d{2}-\d{2}$/.test(j.on_sale_date || "") ? j.on_sale_date : null,
      publisher: j.indicia_publisher || null, cover: /^https?:/.test(j.cover || "") ? j.cover : null, fetched_at: new Date().toISOString(),
    })).catch((e) => { if (e instanceof Throttled) hit429 = true; return null; })));
    const ok = batch.filter(Boolean) as any[];
    ok.forEach((r) => cache.set(r.id, r)); fetched += ok.length;
    if (ok.length) await upsert("gcd_issues", ok);
    if (hit429) break;
  }
  stats.gcd = { listMs, detailMs: Date.now() - started - listMs, listed: ids.length, complete, calls: gcdCalls, fetched, waiting: ids.filter((id) => !cache.has(id)).length };
  for (const id of ids) {
    const r = cache.get(id); if (!r || !r.on_sale_date) continue;
    const pid = pubBy.get(pubCore(r.publisher || "")); if (!pid) continue;
    out.set(keyOf(pid, r.series_name, r.number), {
      id: "gcd-" + id, release_date: r.on_sale_date, title: r.series_name, number: r.number, name: r.title, publisher: pubs.find((p) => p.id === pid).name,
      publisher_id: pid, series_id: seriesBy.get(pid + ":" + norm(r.series_name)) || null, cover_url: r.cover, source_url: `https://www.comics.org/issue/${id}/`,
    });
  }

  // 3. Comic Vine: covers for GCD issues, plus anything GCD doesn't have
  const key = (Deno.env.get("COMICVINE_KEY") || "").trim();
  if (key && budget()) {
    try {
      const issues: any[] = [];
      for (let offset = 0; offset < 3000 && budget(); offset += 100) {
        const j = await cv("issues", { filter: `store_date:${day(from)}|${day(to)}`, field_list: "id,name,issue_number,store_date,volume,image,site_detail_url", limit: "100", offset: String(offset) }, key);
        issues.push(...j.results);
        if (offset + 100 >= j.number_of_total_results) break;
      }
      const volIds = [...new Set(issues.map((i) => i.volume?.id).filter(Boolean))];
      const cached: any[] = volIds.length ? await db(`cv_volumes?select=id,name,publisher&id=in.(${volIds.join(",")})`) : [];
      const vols = new Map(cached.map((v) => [v.id, v]));
      const missing = volIds.filter((id) => !vols.has(id));
      for (let k = 0; k < missing.length && budget(); k += 100) {
        const j = await cv("volumes", { filter: `id:${missing.slice(k, k + 100).join("|")}`, field_list: "id,name,publisher,start_year", limit: "100" }, key);
        const rows = [...new Map(j.results.map((v: any) => [v.id, v])).values()].map((v: any) => ({ id: v.id, name: v.name, publisher: v.publisher?.name || null, start_year: +v.start_year || null }));
        rows.forEach((v: any) => vols.set(v.id, v));
        if (rows.length) await upsert("cv_volumes", rows);
      }
      let covers = 0, added = 0; const dupes: string[] = [];
      for (const i of issues) {
        const v = vols.get(i.volume?.id); const pid = v && pubBy.get(pubCore(v.publisher || ""));
        if (!pid || !i.store_date) continue;
        const k = keyOf(pid, v.name, i.issue_number), img = i.image?.medium_url || i.image?.small_url || null, have = out.get(k);
        if (have) { if (!have.cover_url && img) { have.cover_url = img; covers++; } dupes.push("cv-" + i.id); continue; }
        out.set(k, { id: "cv-" + i.id, release_date: i.store_date, title: v.name, number: i.issue_number || null, name: i.name || null, publisher: pubs.find((p) => p.id === pid).name,
          publisher_id: pid, series_id: seriesBy.get(pid + ":" + norm(v.name || "")) || null, cover_url: img, source_url: i.site_detail_url || null });
        added++;
      }
      // the same comic saved earlier from Comic Vine, now listed by GCD
      for (let k = 0; k < dupes.length; k += 100) await db(`releases?id=in.(${dupes.slice(k, k + 100).map((d) => `"${d}"`).join(",")})`, { method: "DELETE" });
      stats.comicvine = { fetched: issues.length, covers, added, merged: dupes.length };
    } catch (e) { stats.comicvine = { error: String((e as Error).message || e) }; }
  }

  // 4. save, keeping covers found on earlier runs; drop entries in the window that no source lists any more
  const rows = [...out.values()];
  const prev: any[] = rows.length ? await db(`releases?select=id,cover_url&cover_url=not.is.null&id=in.(${rows.map((r) => `"${r.id}"`).join(",")})`) : [];
  const prevCover = new Map(prev.map((r) => [r.id, r.cover_url]));
  rows.forEach((r) => { r.cover_url = r.cover_url || prevCover.get(r.id) || null; r.updated_at = new Date().toISOString(); });
  await upsert("releases", rows);
  if (complete && stats.gcd.waiting === 0) await db(`releases?release_date=gte.${day(weekFrom)}&updated_at=lt.${runStart}`, { method: "DELETE" });
  const old = new Date(); old.setUTCDate(old.getUTCDate() - 30);
  await db(`releases?release_date=lt.${day(old)}`, { method: "DELETE" });

  return Response.json({ ok: true, ...stats, kept: rows.length, linked: rows.filter((r) => r.series_id).length, withCover: rows.filter((r) => r.cover_url).length });
}
