// Lists every page so search engines can find them; rebuilt from the database.
const { loadAll, siteUrl } = require("../lib/data");
module.exports = async (req, res) => {
  const site = siteUrl(req);
  const [pubs, series, issues] = await loadAll();
  const pubIds = new Set(series.filter((s) => issues.some((i) => i.series_id === s.id)).map((s) => s.publisher_id));
  const last = (list) => list.reduce((m, i) => (i.published_at > m ? i.published_at : m), "");
  const urls = [
    { loc: "/", lastmod: last(issues) }, { loc: "/latest", lastmod: last(issues) }, { loc: "/series" }, { loc: "/publishers" },
    { loc: "/releases" },
    ...pubs.filter((p) => pubIds.has(p.id)).map((p) => ({ loc: "/" + p.id })),
    ...series.filter((s) => issues.some((i) => i.series_id === s.id)).map((s) => ({ loc: "/" + s.id, lastmod: last(issues.filter((i) => i.series_id === s.id)) })),
    ...issues.map((i) => ({ loc: `/${i.series_id}/${i.number}`, lastmod: i.published_at })),
  ];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.map((u) => `  <url><loc>${site}${u.loc}</loc>${u.lastmod ? `<lastmod>${u.lastmod.slice(0, 10)}</lastmod>` : ""}</url>`).join("\n") + `\n</urlset>\n`;
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400");
  res.end(xml);
};
