const { randomUUID } = require("node:crypto");
const http = require("node:http");
const https = require("node:https");
const fetch = require("node-fetch");
const { Parser } = require("htmlparser2");
const networkPolicy = require("./network-policy");

const USER_AGENT = "NetVerse/2.2 (+https://github.com/krishnashahane/NetVerse)";
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_GRAPH_NODES = 5000;
const MAX_GRAPH_EDGES = 20000;
const MAX_CRAWL_DURATION_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 5;
const MAX_LINKS_PER_PAGE = 1000;

function domainOf(url) {
  return new URL(url).hostname;
}

function decodeHtml(buffer, contentType) {
  const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1];
  try {
    return new TextDecoder(charset || "utf-8").decode(buffer);
  } catch {
    return new TextDecoder("utf-8").decode(buffer);
  }
}

async function readLimited(response) {
  if (Number(response.headers.get("content-length")) > MAX_HTML_BYTES) {
    throw new Error("Response body exceeds the size limit.");
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > MAX_HTML_BYTES) {
      throw new Error("Response body exceeds the size limit.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

// Returns the page title, its meta description, and the raw link targets.
function parsePage(html) {
  const page = { title: "", description: "", baseHref: "", hrefs: [] };
  let titleState = "waiting";

  const parser = new Parser({
    onopentag(name, attributes) {
      if (name === "title" && titleState === "waiting") {
        titleState = "reading";
      } else if (name === "a" && attributes.href !== undefined) {
        page.hrefs.push(attributes.href);
      } else if (name === "base" && !page.baseHref) {
        page.baseHref = attributes.href || "";
      } else if (
        name === "meta" &&
        !page.description &&
        attributes.name?.toLowerCase() === "description"
      ) {
        page.description = (attributes.content || "").trim().slice(0, 120);
      }
    },
    ontext(text) {
      if (titleState === "reading") page.title += text;
    },
    onclosetag(name) {
      if (name === "title" && titleState === "reading") titleState = "done";
    },
  });
  parser.end(html);

  page.title = page.title.replace(/\s+/g, " ").trim().slice(0, 80);
  return page;
}

// The lookup function is replaceable so tests can crawl a local fixture site.
function createCrawler({ lookup = networkPolicy.safeLookup } = {}) {
  const { normalizeUrl, validateTargetUrl } = networkPolicy;

  // The agents check the resolved address at connection time, so a hostname
  // cannot pass validation and then be re-pointed at a private address.
  const httpAgent = new http.Agent({ lookup });
  const httpsAgent = new https.Agent({ lookup });

  let current = createCrawl({});

  function createCrawl(options) {
    return {
      id: randomUUID(),
      options,
      abort: new AbortController(),
      running: false,
      nodes: new Map(),
      edges: [],
      edgeKeys: new Set(),
      domains: new Set(),
      visited: new Set(),
      pagesVisited: 0,
      errors: 0,
      startedAt: null,
      finishedAt: null,
    };
  }

  async function fetchPage(startUrl, crawlSignal) {
    let currentUrl = startUrl;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      validateTargetUrl(currentUrl);
      crawlSignal.throwIfAborted();

      const controller = new AbortController();
      const abort = () => controller.abort();
      const timeout = setTimeout(abort, REQUEST_TIMEOUT_MS);
      crawlSignal.addEventListener("abort", abort, { once: true });

      try {
        const response = await fetch(currentUrl, {
          headers: {
            "User-Agent": USER_AGENT,
            Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
          },
          redirect: "manual",
          signal: controller.signal,
          agent: ({ protocol }) => (protocol === "https:" ? httpsAgent : httpAgent),
        });

        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location) {
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }

        const contentType = response.headers.get("content-type") || "";
        const isHtml = /text\/html|application\/xhtml\+xml/i.test(contentType);
        const html =
          response.ok && isHtml
            ? decodeHtml(await readLimited(response), contentType)
            : null;

        return { ok: response.ok, status: response.status, html, url: currentUrl };
      } finally {
        clearTimeout(timeout);
        crawlSignal.removeEventListener("abort", abort);
        // Closes the connection when the body was not read to the end.
        controller.abort();
      }
    }

    throw new Error("Too many redirects.");
  }

  function addNode(crawl, url, depth) {
    const existing = crawl.nodes.get(url);
    if (existing) return existing;
    if (crawl.nodes.size >= MAX_GRAPH_NODES) return null;

    const domain = domainOf(url);
    const node = {
      id: crawl.nodes.size,
      url,
      title: domain,
      domain,
      depth,
      linkCount: 0,
    };
    crawl.nodes.set(url, node);
    crawl.domains.add(domain);
    return node;
  }

  function addEdge(crawl, source, target) {
    if (source.id === target.id || crawl.edges.length >= MAX_GRAPH_EDGES) return;

    const key = source.id + "->" + target.id;
    if (crawl.edgeKeys.has(key)) return;

    crawl.edgeKeys.add(key);
    crawl.edges.push({ source: source.id, target: target.id });
    source.linkCount += 1;
    target.linkCount += 1;
  }

  // Visits one page and returns the links found on it.
  async function crawlPage(crawl, url, depth) {
    crawl.visited.add(url);
    crawl.pagesVisited += 1;

    let result;
    try {
      result = await fetchPage(url, crawl.abort.signal);
    } catch {
      if (crawl.abort.signal.aborted) return [];
      crawl.errors += 1;
      const node = addNode(crawl, url, depth);
      if (node) node.title = "[unreachable] " + node.domain;
      return [];
    }

    if (!result.ok) {
      crawl.errors += 1;
      const node = addNode(crawl, url, depth);
      if (node) node.title = "[" + result.status + "] " + node.domain;
      return [];
    }

    // After a redirect the links belong to the page that was really served.
    // Keep it connected to the address that other pages link to.
    const finalUrl = normalizeUrl(result.url, result.url) || url;
    const linkedNode = crawl.nodes.get(url);
    const node = addNode(crawl, finalUrl, depth);
    if (!node) return [];
    if (linkedNode) addEdge(crawl, linkedNode, node);
    if (finalUrl !== url && crawl.visited.has(finalUrl)) return [];
    crawl.visited.add(finalUrl);

    // Images, PDFs and other files are valid pages with nothing to extract.
    if (result.html === null) return [];

    const page = parsePage(result.html);
    if (page.title) node.title = page.title;
    if (page.description) node.description = page.description;

    let base = result.url;
    try {
      if (page.baseHref) base = new URL(page.baseHref, result.url).toString();
    } catch {
      // An invalid <base> is ignored, as browsers do.
    }

    const links = new Set();
    for (const href of page.hrefs) {
      if (links.size >= MAX_LINKS_PER_PAGE) break;
      const link = normalizeUrl(href, base);
      if (link) links.add(link);
    }

    for (const link of links) {
      const target = addNode(crawl, link, depth + 1);
      if (target) addEdge(crawl, node, target);
    }
    return [...links];
  }

  async function run(crawl, seedUrl) {
    const { maxDepth, maxPages, delay } = crawl.options;
    const queue = [{ url: seedUrl, depth: 0 }];
    const queued = new Set([seedUrl]);
    const deadline = Date.now() + MAX_CRAWL_DURATION_MS;

    while (
      queue.length > 0 &&
      crawl.running &&
      crawl.pagesVisited < maxPages &&
      Date.now() < deadline
    ) {
      const { url, depth } = queue.shift();
      if (crawl.visited.has(url)) continue;

      const links = await crawlPage(crawl, url, depth);

      if (depth < maxDepth) {
        for (const link of links) {
          if (queue.length >= maxPages * 4) break;
          if (queued.has(link)) continue;
          queued.add(link);
          queue.push({ url: link, depth: depth + 1 });
        }
      }

      if (queue.length > 0 && crawl.running) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  function finish(crawl) {
    if (!crawl.running) return;
    crawl.running = false;
    crawl.finishedAt = Date.now();
  }

  // Each crawl owns its state, so a stopped crawl that is still winding down
  // can never write into the one that replaced it.
  function start(seedUrl, options) {
    const crawl = createCrawl(options);
    crawl.running = true;
    crawl.startedAt = Date.now();
    current = crawl;

    return run(crawl, seedUrl)
      .catch((error) => {
        crawl.errors += 1;
        console.error("Crawl failed:", error.message);
      })
      .finally(() => finish(crawl));
  }

  function stop() {
    finish(current);
    current.abort.abort();
  }

  function graph() {
    return {
      crawlId: current.id,
      nodes: [...current.nodes.values()],
      edges: current.edges,
      crawling: current.running,
      visited: current.pagesVisited,
      errors: current.errors,
    };
  }

  function stats() {
    const { startedAt, finishedAt } = current;
    return {
      crawling: current.running,
      visited: current.pagesVisited,
      totalNodes: current.nodes.size,
      totalEdges: current.edges.length,
      errors: current.errors,
      domains: current.domains.size,
      domainList: [...current.domains].slice(0, 50),
      startedAt: startedAt && new Date(startedAt).toISOString(),
      finishedAt: finishedAt && new Date(finishedAt).toISOString(),
      elapsed: startedAt ? (finishedAt || Date.now()) - startedAt : 0,
    };
  }

  return { start, stop, graph, stats, isRunning: () => current.running };
}

module.exports = { createCrawler, parsePage };
