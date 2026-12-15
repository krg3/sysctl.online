# sysctl.online

Asks about a Linux system and generates a `sysctl.conf` tuned for it. It is a
static site with no dependencies, build step or backend. Answers never leave
the browser.

## Run it locally

    python3 -m http.server 8000

Open http://localhost:8000. Opening `index.html` directly does not work,
because browsers only load JavaScript modules over HTTP.

## Test

    npm test

Without Node, open http://localhost:8000/tests/ while the server is running.

## Deploy

Serve the repository root from any static host (GitHub Pages, Cloudflare Pages,
Netlify, nginx) and point `sysctl.online` at it. There is nothing to build.

## Where things are

| File | What it holds |
| --- | --- |
| `js/questions.js` | The questions, their defaults and input validation |
| `js/engine.js` | The tuning rules, warnings, and file output |
| `js/detect.js` | The hardware detection command and its parser |
| `js/install.js` | The instructions for applying the file |
| `js/app.js` | The page itself |

## Changing the tuning rules

Each setting is one `set(section, key, value, default, reason)` call in
`js/engine.js`. Please keep to these rules:

- Leave a setting out when the kernel default is already good enough.
- Check which kernel version added the key or changed its default, and guard it
  with `since(major, minor)`.
- Never lower a limit by accident. Defaults rise over time: `tcp_rmem` went from
  6 to 32 MiB in Linux 6.16, for example.
- Give a reason an administrator can check.

The fonts in `assets/fonts` are under the SIL Open Font License, included there.
