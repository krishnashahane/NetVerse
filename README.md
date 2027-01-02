# NetVerse

NetVerse turns websites into a 3D galaxy. Give it a web address and it follows the links it finds, page by page. Every page becomes a star, and every link becomes a line between two stars.

It runs on your own computer. There is no account, no database and no API key.

## Get started

You need [Node.js](https://nodejs.org/) 22.12 or newer, and a browser with WebGL.

```bash
git clone https://github.com/krishnashahane/NetVerse.git
cd NetVerse
npm ci
npm start
```

Open <http://localhost:3000>, type a web address such as `nodejs.org`, and press **LAUNCH**.

To use a different port:

```bash
# macOS and Linux
PORT=4000 npm start

# Windows PowerShell
$env:PORT=4000; npm start
```

## Using the galaxy

| Action | What it does |
|---|---|
| Drag | Turn the galaxy |
| Scroll | Zoom in and out |
| Hover over a star | Show the page title, address and number of links |
| Click a star | Open that page in a new tab |
| Search box | Highlight matching pages |
| Click a domain in the list | Highlight that website |
| `F` | Move the camera to the star under the pointer |
| `R` | Show the whole galaxy again |
| `H` | Hide or show the panel (small screens have a button) |

Bigger stars have more links. Each colour is a different website, though colours repeat when there are more than 20.

**Depth** is how many clicks away from the first page NetVerse will go. **Max pages** is how many pages it will visit. Start small, because the galaxy grows quickly.

## Limits

These limits keep a crawl from running away:

| What | Limit |
|---|---|
| Depth | 1 to 4 (default 2) |
| Pages visited | 1 to 300 (default 60) |
| Wait between pages | 100 to 5,000 ms (default 300) |
| Time per crawl | 5 minutes |
| Time per request | 8 seconds |
| Page size | 2 MB |
| Redirects followed per page | 5 |
| Links read per page | 1,000 |
| Galaxy size | 5,000 pages and 20,000 links |
| Start and stop requests | 10 per minute for each visitor |

Good to know:

- NetVerse reads plain HTML. Links that a page adds later with JavaScript are not found.
- The part of an address after `?` or `#` is ignored, so `/news?page=2` counts as `/news`.
- One crawl runs at a time, and everyone using the same server sees the same galaxy.
- The galaxy is kept in memory. Restarting the server clears it.
- NetVerse does not read `robots.txt`. Only crawl sites you own or have permission to crawl.

## API

| Method | Path | What it does |
|---|---|---|
| `POST` | `/api/crawl` | Start a crawl |
| `POST` | `/api/stop` | Stop the current crawl |
| `GET` | `/api/graph` | Get the pages and links found so far |
| `GET` | `/api/stats` | Get totals, errors and timing |
| `GET` | `/api/health` | Check that the server is running |

```bash
curl -X POST http://localhost:3000/api/crawl \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com","depth":2,"pages":60,"delay":300}'
```

Only `url` is required.

## Security

NetVerse fetches addresses that people type in, so it is built to stay away from private networks:

- Only `http` and `https` addresses are allowed, and never with a username or password inside.
- Private, local and reserved IP addresses are blocked. This is checked again on every redirect and every time a connection is made.
- Other websites cannot start or stop crawls through your browser.
- Text from crawled pages is always shown as plain text, never as HTML.
- Three.js is served from your own server, so the page loads nothing from other sites.

NetVerse has no login. If you put it on the internet, anyone who can reach it can start a crawl. Place it behind a reverse proxy with HTTPS and access control, and use a firewall to block outgoing traffic to private networks. Behind a proxy, all visitors share one request limit. Use a process manager such as systemd or Docker so it restarts if the machine does.

## Development

```bash
npm run dev   # restarts when a file changes
npm test      # runs all tests, no internet needed
npm audit     # checks packages for known problems
```

| File | What is in it |
|---|---|
| `server.js` | Web server and API |
| `lib/crawler.js` | Fetching pages and building the graph |
| `lib/network-policy.js` | Rules for which addresses are allowed |
| `public/index.html` | The 3D page |
| `test/` | Tests |

GitHub runs the tests on Linux, Windows and macOS for every pull request.

## If something goes wrong

- **"Unsupported engine" during install**: your Node.js is too old. Install the current version from [nodejs.org](https://nodejs.org/).
- **"Port 3000 is already in use"**: start it with another port, as shown above.
- **"Could not load that page"**: check the address. Some sites also block crawlers, or show only one star because they build their links with JavaScript.
- **"This browser cannot show 3D graphics"**: turn on hardware acceleration in your browser settings.

Found a bug? [Open an issue](https://github.com/krishnashahane/NetVerse/issues).

## License

[MIT](LICENSE)
