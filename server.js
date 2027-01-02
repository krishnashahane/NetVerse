const express = require("express");
const path = require("node:path");
const { createCrawler } = require("./lib/crawler");
const { normalizeUrl, validateTargetUrl } = require("./lib/network-policy");

const app = express();
const PORT = Number(process.env.PORT || 3000);

const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT = 10;
const MAX_RATE_BUCKETS = 5000;

const rateBuckets = new Map();
const crawler = createCrawler();

function requestKey(req) {
  return req.socket?.remoteAddress || "unknown";
}

function pruneRateBuckets(now) {
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.startedAt >= RATE_WINDOW_MS) {
      rateBuckets.delete(key);
    }
  }
}

function crawlRateLimit(req, res, next) {
  const now = Date.now();
  const key = requestKey(req);
  let bucket = rateBuckets.get(key);

  if (!bucket || now - bucket.startedAt >= RATE_WINDOW_MS) {
    if (bucket) rateBuckets.delete(key);
    pruneRateBuckets(now);

    // Keep the per-process limiter bounded even if many source IPs appear.
    if (rateBuckets.size >= MAX_RATE_BUCKETS) {
      const oldestKey = rateBuckets.keys().next().value;
      if (oldestKey !== undefined) rateBuckets.delete(oldestKey);
    }

    bucket = { startedAt: now, count: 1 };
    rateBuckets.set(key, bucket);
    return next();
  }

  // Refresh insertion order so the oldest live bucket can be evicted safely.
  rateBuckets.delete(key);
  rateBuckets.set(key, bucket);

  if (bucket.count >= RATE_LIMIT) {
    res.setHeader(
      "Retry-After",
      String(Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - bucket.startedAt)) / 1000))),
    );
    return res
      .status(429)
      .json({ error: "Too many crawl requests. Try again shortly." });
  }

  bucket.count += 1;
  return next();
}

app.disable("x-powered-by");

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline'; " +
      "style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data:; font-src 'self' data:; " +
      "connect-src 'self'; object-src 'none'; base-uri 'self'; " +
      "form-action 'self'; frame-ancestors 'none'",
  );
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  } else {
    res.setHeader("Cache-Control", "no-cache");
  }
  next();
});

// Other websites must not be able to start or stop crawls from a visitor's browser.
app.use("/api", (req, res, next) => {
  if (req.method === "POST" && req.headers["sec-fetch-site"] === "cross-site") {
    return res.status(403).json({ error: "Cross-site requests are not allowed." });
  }
  return next();
});

app.use(express.json({ limit: "32kb", strict: true }));
app.use(express.static(path.join(__dirname, "public"), {
  etag: true,
  maxAge: 0,
  fallthrough: true,
}));

// Three.js is served from the installed package, so the page needs no CDN.
const threeBuild = path.dirname(require.resolve("three"));
app.use("/vendor/three/build", express.static(threeBuild));
app.use("/vendor/three/addons", express.static(path.join(threeBuild, "../examples/jsm")));

function boundedInteger(value, fallback, minimum, maximum, name) {
  if (value === undefined || value === null) return fallback;
  const parsed = typeof value === "number" ? value :
    (typeof value === "string" && value.trim() !== "" ? Number(value) : NaN);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(name + " must be a whole number.");
  }
  return Math.min(maximum, Math.max(minimum, parsed));
}

app.post("/api/crawl", crawlRateLimit, (req, res) => {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return res.status(400).json({ error: "A JSON object is required." });
  }

  const { url, depth, pages, delay } = req.body;

  if (typeof url !== "string" || !url.trim()) {
    return res.status(400).json({ error: "url is required" });
  }

  let parsed;
  try {
    parsed = validateTargetUrl(url.trim());
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  if (crawler.isRunning()) {
    return res
      .status(409)
      .json({ error: "A crawl is already in progress. Stop it first." });
  }

  const normalizedSeed = normalizeUrl(parsed.toString(), parsed.toString());
  if (!normalizedSeed) {
    return res.status(400).json({ error: "Invalid crawl URL." });
  }

  let maxDepth;
  let maxPages;
  let crawlDelay;
  try {
    maxDepth = boundedInteger(depth, 2, 1, 4, "depth");
    maxPages = boundedInteger(pages, 60, 1, 300, "pages");
    crawlDelay = boundedInteger(delay, 300, 100, 5000, "delay");
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  crawler.start(normalizedSeed, { maxDepth, maxPages, delay: crawlDelay });

  return res.json({
    status: "started",
    seedUrl: normalizedSeed,
    maxDepth,
    maxPages,
    crawlDelay,
  });
});

app.post("/api/stop", crawlRateLimit, (_req, res) => {
  crawler.stop();
  const { visited, totalNodes, totalEdges } = crawler.stats();
  return res.json({
    status: "stopped",
    visited,
    nodes: totalNodes,
    edges: totalEdges,
  });
});

app.get("/api/graph", (_req, res) => res.json(crawler.graph()));

app.get("/api/stats", (_req, res) => res.json(crawler.stats()));

app.get("/api/health", (_req, res) => {
  return res.json({ status: "ok", uptime: process.uptime() });
});

app.use((req, res) => {
  res.status(404).json({ error: "Not found." });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  if (error && error.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body exceeds the 32 KB limit." });
  }
  if (error && error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Malformed JSON request body." });
  }

  if (error?.status >= 400 && error.status < 500) {
    return res.status(error.status).json({ error: "Invalid request." });
  }

  console.error("Unhandled request error:", error?.message || "unknown error");
  return res.status(500).json({ error: "Internal server error." });
});

if (require.main === module) {
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
    console.error("PORT must be a whole number from 0 to 65535.");
    process.exit(1);
  }

  const server = app.listen(PORT, (error) => {
    if (error) {
      console.error(
        error.code === "EADDRINUSE"
          ? `Port ${PORT} is already in use. Set PORT to use another one.`
          : `NetVerse could not start: ${error.message}`,
      );
      process.exit(1);
    }
    console.log(`\n  NetVerse running at http://localhost:${server.address().port}\n`);
  });

  const shutdown = () => {
    crawler.stop();
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

module.exports = app;
