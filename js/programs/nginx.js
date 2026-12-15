import { collector, clamp, pow2ceil, service, su } from './common.js';
import { PEAK_CONNS, listenBacklog } from '../engine.js';

const CORE = 'https://nginx.org/en/docs/ngx_core_module.html';
const HTTP = 'https://nginx.org/en/docs/http/';

export function generate(s) {
  const { settings, set } = collector('nginx');
  const conns = PEAK_CONNS[s.conns];
  const proxy = s.ngServe !== 'static';
  const files = s.ngServe !== 'proxy';
  const opt = (x) => s.ngOpts.includes(x);

  // A proxied client uses two connections: one in, one out.
  const perWorker = clamp(pow2ceil((conns * (proxy ? 2 : 1) * 1.5) / s.cores), 1024, 524288);

  set('main', 'worker_processes', 'auto', '1, or auto on most distributions', 'Runs one worker for each CPU core.', { doc: `${CORE}#worker_processes` });
  set('main', 'worker_rlimit_nofile', perWorker * 2, 'the service\'s limit', 'Lets each worker open enough files for its connections and the files it sends.', { doc: `${CORE}#worker_rlimit_nofile` });
  set('events', 'worker_connections', perWorker, '512, or 768 on Debian', `Connections per worker. Sized for ${conns.toLocaleString('en-US')} clients over ${s.cores} ${s.cores === 1 ? 'worker' : 'workers'}${proxy ? ', counting the second connection to your app' : ''}, with room to spare.`, { doc: `${CORE}#worker_connections` });

  if (files) {
    set('http', 'sendfile', 'on', 'off, or on with most packages', 'Sends files straight from the system\'s cache without copying them through nginx.', { doc: `${HTTP}ngx_http_core_module.html#sendfile` });
    set('http', 'tcp_nopush', 'on', 'off', 'Fills packets before sending them, so files take fewer packets.', { doc: `${HTTP}ngx_http_core_module.html#tcp_nopush` });
    set('http', 'open_file_cache', 'max=10000 inactive=30s', 'off', 'Remembers open files instead of looking them up on every request. Replaced files can take up to a minute to show.', { doc: `${HTTP}ngx_http_core_module.html#open_file_cache` });
  }
  if (s.ngUpload !== 1) {
    set('http', 'client_max_body_size', `${s.ngUpload}m`, '1m', 'The largest upload allowed. Larger ones get a 413 error.', { doc: `${HTTP}ngx_http_core_module.html#client_max_body_size` });
  }
  if (opt('tls')) {
    const doc = { doc: `${HTTP}ngx_http_ssl_module.html#ssl_session_cache` };
    set('http', 'ssl_session_cache', 'shared:SSL:10m', 'none', 'Lets returning visitors skip part of the HTTPS setup. 10 MB holds about 40,000 sessions.', doc);
    set('http', 'ssl_session_timeout', '1h', '5m', 'How long a visitor can return and still skip it.', doc);
  }
  if (opt('gzip')) {
    const doc = { doc: `${HTTP}ngx_http_gzip_module.html` };
    set('http', 'gzip', 'on', 'off, or on with Debian', 'Compresses text, which typically shrinks it by more than half.', doc);
    set('http', 'gzip_types', 'text/plain text/css text/javascript application/javascript application/json application/xml image/svg+xml', 'text/html only', 'Compresses the other kinds of text too. Images and video are already compressed.', doc);
    set('http', 'gzip_min_length', 1024, 20, 'Skips tiny responses, where compression gains nothing.', doc);
    set('http', 'gzip_vary', 'on', 'off', 'Tells caches to keep compressed and plain copies apart.', doc);
    if (proxy) set('http', 'gzip_proxied', 'any', 'off', 'Also compresses responses to requests that come through a CDN or load balancer.', doc);
  }
  if (conns >= 100_000) {
    set('http', 'reset_timedout_connection', 'on', 'off', 'Frees the memory of clients that have stopped responding right away.', { doc: `${HTTP}ngx_http_core_module.html#reset_timedout_connection` });
  }
  if (s.security !== 'none') {
    set('http', 'server_tokens', 'off', 'on', 'Stops showing your nginx version to visitors.', { doc: `${HTTP}ngx_http_core_module.html#server_tokens` });
  }

  const notes = [{ title: 'This file cannot be dropped in', body: 'nginx refuses to start if a setting appears twice, and your nginx.conf already has some of these. Merge them in by hand, replacing any line that is already there.' }];
  if (conns >= 100_000) {
    notes.push({ title: 'Raise the queue for new connections', body: `nginx queues only 511 by default, whatever the kernel allows. Add backlog=${listenBacklog(s)} to one listen line for each port, for example: listen 443 ssl backlog=${listenBacklog(s)};` });
  }
  if (proxy) {
    notes.push({ title: 'Reuse connections to your app', body: 'From nginx 1.29.7 this is automatic. On older versions, add keepalive 32; to the upstream block, and proxy_http_version 1.1; and proxy_set_header Connection ""; next to proxy_pass.' });
  }

  return {
    settings,
    notes,
    untouched: [
      { key: 'multi_accept', why: 'Often recommended, but it tends to pile connections onto one worker.' },
      { key: 'use epoll', why: 'nginx already picks this on Linux.' },
      { key: 'gzip_comp_level 9', why: 'Uses far more CPU than the default for files that are barely smaller.' },
      { key: 'keepalive_timeout, keepalive_requests', why: 'The defaults suit nearly every site.' },
    ],
    steps: [
      { title: 'Back up your current file', body: 'So you can go straight back if something breaks.', code: `${su(s)} cp /etc/nginx/nginx.conf /etc/nginx/nginx.conf.before` },
      { title: 'Merge in the settings', body: 'Put the first group at the top level, and the others inside the events and http blocks that are already there. Replace lines that exist and add the rest.', code: `${su(s)} ${s.distro === 'alpine' ? 'vi' : 'nano'} /etc/nginx/nginx.conf` },
      { title: 'Check it for mistakes', body: 'It should say the test is successful. A “duplicate” error means the old line is still there.', code: `${su(s)} nginx -t` },
      { title: 'Apply it', body: 'A reload does not drop any visitors.', code: service(s, 'reload', 'nginx') },
      { title: 'To undo it', body: 'Put the backup back and reload.', code: `${su(s)} cp /etc/nginx/nginx.conf.before /etc/nginx/nginx.conf\n${service(s, 'reload', 'nginx')}` },
    ],
    fileName: 'nginx-sysctl-online.conf',
    cmdPath: null,
    format: {
      path: 'Merge into /etc/nginx/nginx.conf',
      sections: [['main', 'Top level'], ['events', 'Connections', 'events'], ['http', 'Web traffic', 'http']],
      line: () => ['', ' ', ';'],
    },
  };
}
