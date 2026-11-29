// Renders each page on the server (same code the browser runs), so search engines and
// link previews see the full recap, a real title, description and cover image.
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");
const { loadAll, siteUrl } = require("../lib/data");

const TEMPLATE = fs.readFileSync(path.join(process.cwd(), "src", "page.html"), "utf8");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function headTags(meta, url, site, h) {
  const img = meta.img ? (meta.img.startsWith("http") ? meta.img : site + meta.img) : site + "/icon-512.png";
  const t = [
    `<meta name="description" content="${esc(meta.desc)}">`,
    `<link rel="canonical" href="${esc(url)}">`,
    `<meta property="og:site_name" content="Meanwhile…">`,
    `<meta property="og:type" content="${meta.type || "website"}">`,
    `<meta property="og:title" content="${esc(meta.title)}">`,
    `<meta property="og:description" content="${esc(meta.desc)}">`,
    `<meta property="og:url" content="${esc(url)}">`,
    `<meta property="og:image" content="${esc(img)}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
  ];
  if (meta.noindex) t.push(`<meta name="robots" content="noindex">`);
  if (meta.ld) t.push(`<script type="application/ld+json">${JSON.stringify(meta.ld).replace(/</g, "\\u003c")}</script>`);
  return t.join("\n");
}

module.exports = async (req, res) => {
  const u = new URL(req.url, "http://x");
  let pathname = u.searchParams.get("path") || u.pathname || "/";
  if (!pathname.startsWith("/")) pathname = "/" + pathname;
  // one address per page: no trailing slash
  if (pathname.length > 1 && pathname.endsWith("/")) {
    res.statusCode = 308; res.setHeader("Location", pathname.replace(/\/+$/, "")); return res.end();
  }
  const site = siteUrl(req);
  let data;
  try { data = await loadAll(); } catch (e) {
    // Supabase hiccup: serve the plain page and let the browser load data itself
    res.setHeader("Cache-Control", "no-store"); res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end(TEMPLATE);
  }
  const html = TEMPLATE.replace("</head>",
    `<script id="mw-data" type="application/json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>\n</head>`);

  const vc = new VirtualConsole(); // keep page console noise out of logs
  const dom = new JSDOM(html, {
    url: site + pathname, runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      w.__SSR = true;
      w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      w.scrollTo = () => {};
      w.fetch = () => Promise.reject(new Error("no network during server render"));
    },
  });
  const w = dom.window;
  for (let k = 0; k < 40 && w.document.querySelector("#app .loading, #app:empty"); k++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 0));

  const h = w.H(pathname);
  const meta = w.pageMeta(h);
  const doc = w.document;
  doc.querySelectorAll(".sheet,#consent,.toast").forEach((x) => x.remove());
  const url = site + (h === "home" ? "/" : pathname);
  const m = meta || { title: "Page not found · Meanwhile…", desc: "That page doesn't exist.", noindex: true };
  if (meta && meta.type === "article") {
    m.ld = { "@context": "https://schema.org", "@type": "Article", headline: meta.title.replace(/ · Meanwhile… comic recaps$/, ""),
      description: meta.desc, image: meta.img ? [meta.img] : undefined, datePublished: meta.published, mainEntityOfPage: url,
      publisher: { "@type": "Organization", name: "Meanwhile…", logo: { "@type": "ImageObject", url: site + "/icon-512.png" } } };
  } else if (h === "home") {
    m.ld = { "@context": "https://schema.org", "@type": "WebSite", name: "Meanwhile…", url: site + "/" };
  }
  doc.title = m.title;
  doc.querySelectorAll('meta[name="description"],link[rel="canonical"],meta[property^="og:"],meta[name^="twitter:"]').forEach((x) => x.remove());
  let out = dom.serialize().replace("</head>", headTags(m, url, site, h) + "\n</head>");
  w.close();

  res.statusCode = meta ? 200 : 404;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, s-maxage=300, stale-while-revalidate=86400");
  res.end(out);
};
