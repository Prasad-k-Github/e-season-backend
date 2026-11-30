const test = require('node:test');
const assert = require('node:assert/strict');
const news = require('../src/services/news');

const FEED = `<?xml version="1.0"?><rss><channel>
<item><title>Train services resume on coastal line - Daily Example</title><link>https://example.com/a</link><pubDate>Mon, 30 Nov 2026 08:00:00 GMT</pubDate><source url="https://example.com">Daily Example</source></item>
<item><title><![CDATA[Fares &amp; passes: what changes - News Two]]></title><link>https://example.com/b?x=1&amp;y=2</link><pubDate>Tue, 01 Dec 2026 08:00:00 GMT</pubDate></item>
<item><title>Bad link</title><link>javascript:alert(1)</link></item>
<item><link>https://example.com/no-title</link></item>
</channel></rss>`;

test('parseFeed: headline and source split, newest first, unsafe or incomplete items dropped', () => {
  const items = news.parseFeed(FEED);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'Fares & passes: what changes');
  assert.equal(items[0].source, 'News Two');
  assert.equal(items[0].link, 'https://example.com/b?x=1&y=2');
  assert.equal(items[1].title, 'Train services resume on coastal line');
  assert.equal(items[1].source, 'Daily Example');
  assert.equal(items[1].publishedAt, '2026-11-30T08:00:00.000Z');
});

test('latest: caches, and falls back to the old list when the feed fails', async () => {
  news._test.reset();
  let calls = 0;
  news._test.setFetcher(async (url) => { if (/rss/.test(url) || /news\.google/.test(url)) calls++; return { ok: true, text: async () => FEED }; });
  assert.equal((await news.latest()).items.length, 2);
  await news.latest();
  assert.equal(calls, 1, 'second call uses the cache');

  news._test.reset();
  news._test.setFetcher(async () => { throw new Error('offline'); });
  assert.deepEqual((await news.latest()).items, []);
  news._test.setFetcher(async () => ({ ok: false, status: 503 }));
  assert.deepEqual((await news.latest()).items, [], 'never throws');
});

test('parseFeed: picks up the picture an item carries', () => {
  const xml = `<rss xmlns:media="x"><channel>
<item><title>A</title><link>https://e.com/a</link><media:content url="https://img.e.com/a.jpg" medium="image"/></item>
<item><title>B</title><link>https://e.com/b</link><enclosure url="https://img.e.com/b.png" type="image/png" length="1"/></item>
<item><title>C</title><link>https://e.com/c</link><description>&lt;img src="https://img.e.com/c.jpg"&gt; text</description></item>
<item><title>D</title><link>https://e.com/d</link><media:thumbnail url="javascript:x"/></item>
</channel></rss>`;
  const by = Object.fromEntries(news.parseFeed(xml).map((i) => [i.title, i.image]));
  assert.deepEqual(by, { A: 'https://img.e.com/a.jpg', B: 'https://img.e.com/b.png', C: 'https://img.e.com/c.jpg', D: null });
});

test('latest: reads og:image from the article when the feed has no picture, and skips private hosts', async () => {
  news._test.reset();
  const feed = `<rss><channel>
<item><title>One</title><link>https://example.com/one</link><pubDate>Tue, 01 Dec 2026 08:00:00 GMT</pubDate></item>
<item><title>Two</title><link>http://127.0.0.1/two</link><pubDate>Mon, 30 Nov 2026 08:00:00 GMT</pubDate></item>
</channel></rss>`;
  const asked = [];
  news._test.setFetcher(async (url) => {
    asked.push(url);
    if (url === 'https://example.com/one') return { ok: true, text: async () => '<meta property="og:image" content="https://cdn.example.com/one.jpg">' };
    return { ok: true, text: async () => feed };
  });
  const { items } = await news.latest();
  assert.equal(items.find((i) => i.title === 'One').image, 'https://cdn.example.com/one.jpg');
  assert.equal(items.find((i) => i.title === 'Two').image, null);
  assert.ok(!asked.includes('http://127.0.0.1/two'));
});
