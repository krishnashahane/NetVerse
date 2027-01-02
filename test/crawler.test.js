const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const dns = require("node:dns");
const { once } = require("node:events");

const { createCrawler, parsePage } = require("../lib/crawler");

const html = (body) => ({ type: "text/html; charset=utf-8", body });
const pages = {
  "/": html(
    "<title>Home &amp; away</title><meta name='description' content='Start'>" +
      "<a href='/a'>a</a><a href='/old'>old</a><a href='/missing'>x</a>" +
      "<a href='/file.pdf'>pdf</a><a href='http://127.0.0.1/'>private</a>",
  ),
  "/a": html("<title>Page A</title><a href='/'>home</a>"),
  "/new": html("<title>New home</title><a href='/deep'>deep</a>"),
  "/deep": html("<title>Deep</title>"),
  "/file.pdf": { type: "application/pdf", body: "%PDF" },
  "/huge": html("x".repeat(2 * 1024 * 1024 + 1)),
  "/latin1": { type: "text/html; charset=iso-8859-1", body: Buffer.from("<title>Caf\xe9</title>", "latin1") },
};

let server;
let site;

// Resolves every hostname to the local fixture server.
const lookup = (_hostname, options, callback) =>
  options.all
    ? callback(null, [{ address: "127.0.0.1", family: 4 }])
    : callback(null, "127.0.0.1", 4);

const options = { maxDepth: 2, maxPages: 50, delay: 1 };
const byPath = (crawler) =>
  Object.fromEntries(crawler.graph().nodes.map((node) => [new URL(node.url).pathname, node]));

test.before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/slow") return;
    if (req.url === "/old") return res.writeHead(302, { location: "/new" }).end();
    if (req.url === "/loop") return res.writeHead(302, { location: "/loop" }).end();
    if (req.url === "/to-private") {
      return res.writeHead(302, { location: "http://169.254.169.254/" }).end();
    }
    const page = pages[req.url];
    if (!page) return res.writeHead(404).end();
    return res.writeHead(200, { "content-type": page.type }).end(page.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  site = "http://site.test:" + server.address().port;
});

test.after(() => {
  server.closeAllConnections();
  server.close();
});

test("a crawl maps pages, redirects, files and broken links", async () => {
  const crawler = createCrawler({ lookup });
  await crawler.start(site + "/", options);

  const nodes = byPath(crawler);
  assert.equal(nodes["/"].title, "Home & away");
  assert.equal(nodes["/"].description, "Start");
  assert.equal(nodes["/a"].title, "Page A");
  assert.equal(nodes["/new"].title, "New home");
  assert.equal(nodes["/deep"].title, "Deep");
  assert.equal(nodes["/missing"].title, "[404] site.test");
  assert.ok(nodes["/file.pdf"]);
  assert.equal(crawler.graph().nodes.length, 7);

  const { edges, errors, crawling } = crawler.graph();
  const linked = (from, to) =>
    edges.some((e) => e.source === nodes[from].id && e.target === nodes[to].id);
  assert.ok(linked("/", "/a"));
  assert.ok(linked("/a", "/"));
  assert.ok(linked("/old", "/new"));
  assert.ok(linked("/new", "/deep"));
  assert.equal(errors, 1);
  assert.equal(crawling, false);
});

test("the page limit is respected", async () => {
  const crawler = createCrawler({ lookup });
  await crawler.start(site + "/", { ...options, maxPages: 1 });
  assert.equal(crawler.stats().visited, 1);

  // A redirect is still one visited page.
  await crawler.start(site + "/old", { ...options, maxPages: 2 });
  assert.equal(crawler.stats().visited, 2);
  assert.equal(byPath(crawler)["/deep"].title, "Deep");
});

test("unsafe or unusable responses are reported as unreachable", async () => {
  for (const path of ["/to-private", "/loop", "/huge"]) {
    const crawler = createCrawler({ lookup });
    await crawler.start(site + path, options);
    assert.equal(crawler.stats().errors, 1, path);
    assert.match(crawler.graph().nodes[0].title, /^\[unreachable\]/, path);
  }
});

test("the declared charset is used", async () => {
  const crawler = createCrawler({ lookup });
  await crawler.start(site + "/latin1", options);
  assert.equal(crawler.graph().nodes[0].title, "Café");
});

test("a stopped crawl cannot affect the next one", async () => {
  const crawler = createCrawler({ lookup });
  const first = crawler.start(site + "/slow", options);
  await new Promise((resolve) => setTimeout(resolve, 50));
  crawler.stop();
  assert.equal(crawler.isRunning(), false);

  const second = crawler.start(site + "/a", { ...options, maxDepth: 1 });
  await first;
  assert.equal(crawler.isRunning(), true);
  await second;
  assert.equal(byPath(crawler)["/a"].title, "Page A");
  assert.equal(byPath(crawler)["/slow"], undefined);
  assert.equal(crawler.stats().errors, 0);
});

test("elapsed time stops when the crawl ends", async () => {
  const crawler = createCrawler({ lookup });
  await crawler.start(site + "/a", { ...options, maxPages: 1 });
  const { elapsed } = crawler.stats();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(crawler.stats().elapsed, elapsed);
});

test("by default, hostnames that resolve to private addresses are blocked", async (t) => {
  let requests = 0;
  const count = () => { requests += 1; };
  server.on("request", count);
  t.mock.method(dns, "lookup", (_hostname, _options, callback) =>
    callback(null, [{ address: "127.0.0.1", family: 4 }]),
  );

  const crawler = createCrawler();
  await crawler.start(site + "/", options);
  server.off("request", count);

  assert.equal(dns.lookup.mock.callCount(), 1);
  assert.equal(requests, 0);
  assert.equal(crawler.stats().errors, 1);
});

test("relative links follow the page's base address", () => {
  const page = parsePage("<base href='/docs/'><a href='guide'>guide</a><a>none</a>");
  assert.equal(page.baseHref, "/docs/");
  assert.deepEqual(page.hrefs, ["guide"]);
});
