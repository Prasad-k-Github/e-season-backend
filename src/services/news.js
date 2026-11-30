// Latest train news for the app's home screen. Reads a public RSS feed (Google News search by default,
// no key needed), keeps the answer for 30 minutes, and never fails the request: if the feed cannot be
// reached it serves the last good answer or an empty list.
const FEED_URL = () => process.env.NEWS_FEED_URL
  || 'https://news.google.com/rss/search?q=%22Sri+Lanka+Railways%22+OR+%22Sri+Lanka+train%22&hl=en-LK&gl=LK&ceid=LK:en';
const TTL_MS = 30 * 60 * 1000;
const MAX_ITEMS = 10;

let cache = { at: 0, items: [] };
let fetcher = (url, opts) => fetch(url, opts); // replaced in tests

function decode(text) {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}
const pick = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? decode(m[1]).trim() : null;
};

/** RSS 2.0 text -> [{title, link, source, publishedAt}], newest first. Items without a title or an http(s) link are dropped. */
function parseFeed(xml) {
  const items = [];
  for (const m of String(xml).matchAll(/<item\b[\s\S]*?<\/item>/gi)) {
    const block = m[0];
    let title = pick(block, 'title');
    const link = pick(block, 'link');
    if (!title || !link || !/^https?:\/\//i.test(link)) continue;
    let source = pick(block, 'source');
    // Google News writes "Headline - Source"; show them separately.
    const dash = title.lastIndexOf(' - ');
    if (dash > 0) {
      const tail = title.slice(dash + 3);
      if (!source || source === tail) source = tail;
      title = title.slice(0, dash);
    }
    const when = Date.parse(pick(block, 'pubDate') || '');
    items.push({ title: title.slice(0, 200), link, source: source ? source.slice(0, 80) : null,
      publishedAt: Number.isNaN(when) ? null : new Date(when).toISOString() });
  }
  return items.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || '')).slice(0, MAX_ITEMS);
}

async function latest() {
  if (Date.now() - cache.at < TTL_MS) return { items: cache.items };
  try {
    const res = await fetcher(FEED_URL(), { signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'e-season/1.0' } });
    if (!res.ok) throw new Error(`feed answered ${res.status}`);
    cache = { at: Date.now(), items: parseFeed(await res.text()) };
  } catch (err) {
    console.warn('news feed unavailable:', err.message);
    cache = { at: Date.now() - TTL_MS + 60 * 1000, items: cache.items }; // retry in a minute, keep serving the old list
  }
  return { items: cache.items };
}

module.exports = { latest, parseFeed, _test: { setFetcher: (f) => { fetcher = f; }, reset: () => { cache = { at: 0, items: [] }; } } };
