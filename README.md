# sysctl.online

Asks about a Linux system and generates a `sysctl.conf` tuned for it, plus
matching config for PostgreSQL, MySQL or MariaDB, Redis or Valkey, nginx,
PHP-FPM, ZFS and systemd service limits. It is a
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

Publish `index.html`, `assets/`, `css/` and `js/` to any static host and point
`sysctl.online` at it. There is nothing to build. Never publish `.git`.

Visitors run what this site gives them as root, so anyone who can alter the site
in transit or on the server can take over their machines. In production:

- Serve it over HTTPS only and redirect HTTP.
- Keep the files owned by an account the web server cannot write as.
- Keep third-party scripts, analytics included, off the page.
- Send these headers:

      Strict-Transport-Security: max-age=31536000
      Content-Security-Policy: frame-ancestors 'none'
      X-Content-Type-Options: nosniff
      Cache-Control: no-cache

`deploy/nginx.conf` is the config the live server uses, and does all of this except
HTTPS, which the tunnel in front of it handles.

`frame-ancestors` only works as a header. The rest of the policy is in
`index.html`, and browsers enforce both.

## Where things are

| File | What it holds |
| --- | --- |
| `js/questions.js` | The questions, their defaults and input validation |
| `js/engine.js` | The tuning rules, warnings, and file output |
| `js/programs/` | One file per program, and `index.js`, which runs them all |
| `js/memory.js` | How memory is split between the programs |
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

The same rules apply in `js/programs/`. Two more matter there:

- Take memory from `share(plan, id)`, never from `s.ram`, so files made together
  do not promise the same memory twice.
- Many programs refuse to start on an unknown setting. Check the name exists in
  every version the form offers.

To add a program, write `js/programs/<id>.js`, list it in
`js/programs/index.js`, and add its id and questions to `js/questions.js`.

The fonts in `assets/fonts` are under the SIL Open Font License, included there.
