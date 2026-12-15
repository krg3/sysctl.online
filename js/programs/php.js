import { FILE, collector, clamp, install, service, su } from './common.js';
import { share, formatMb } from '../memory.js';

const DOC = { doc: 'https://www.php.net/manual/en/install.fpm.configuration.php' };

export function generate(s, plan) {
  const { settings, set } = collector('php');
  const mem = share(plan, 'php');
  const fits = Math.max(1, Math.floor(mem / s.phpProc));
  const useful = s.cores * 32;
  const children = Math.min(fits, useful);
  const capped = children < fits;

  const pm = { steady: 'static', varies: 'dynamic', quiet: 'ondemand' }[s.phpTraffic];
  if (pm !== 'dynamic') {
    set('processes', 'pm', pm, 'dynamic',
      pm === 'static' ? 'Keeps every process running, so there is never a wait to start one.' : 'Starts processes only when a request arrives. The first visitor after a quiet spell waits slightly longer.', DOC);
  }
  set('processes', 'pm.max_children', children, 5,
    capped
      ? `The most requests handled at once. Memory allows ${fits}, but ${s.cores} CPU ${s.cores === 1 ? 'core' : 'cores'} would struggle with more than ${children}.`
      : `The most requests handled at once: ${formatMb(mem)} at ${s.phpProc} MB each. More than this and the server could run out of memory.`, DOC);
  if (pm === 'dynamic') {
    const min = Math.max(1, Math.round(children / 8));
    const start = Math.max(min, Math.round(children / 4));
    const max = clamp(Math.round(children / 2), start, children);
    set('processes', 'pm.start_servers', start, 2, 'Processes to start with.', DOC);
    set('processes', 'pm.min_spare_servers', min, 1, 'Always keeps this many free for new requests.', DOC);
    set('processes', 'pm.max_spare_servers', max, 3, 'Stops idle processes beyond this number, to give memory back.', DOC);
  }
  set('processes', 'pm.max_requests', 1000, '0, never', 'Replaces each process after 1,000 requests, so slow memory leaks in PHP code never add up.', DOC);

  const v = s.phpVersion;
  const short = v.replace('.', '');
  const dir = { debian: `/etc/php/${v}/fpm/pool.d`, rhel: '/etc/php-fpm.d', arch: '/etc/php/php-fpm.d', suse: '/etc/php8/fpm/php-fpm.d', alpine: `/etc/php${short}/php-fpm.d`, other: '/etc/php-fpm.d' }[s.distro];
  const unit = { debian: `php${v}-fpm`, alpine: `php-fpm${short}` }[s.distro] ?? 'php-fpm';
  const binary = { debian: `php-fpm${v}`, alpine: `php-fpm${short}` }[s.distro] ?? 'php-fpm';
  const fileName = `zz-${FILE}.conf`;
  const path = `${dir}/${fileName}`;

  const notes = [];
  if (children < 4) notes.push({ title: 'Very few requests can run at once', body: 'There is only memory for a handful of PHP processes. Give PHP more memory, or use a page cache so fewer requests reach it.' });
  notes.push({ title: 'Measure the memory per process', body: 'Everything here depends on that number. Check it once the site has been busy for a while, then come back and update it.' });
  notes.push({ title: 'Make sure OPcache is on', body: 'It keeps compiled PHP code in memory and usually helps more than anything in this file. It is set in php.ini, because it cannot be set for a single pool. For large apps, raise opcache.memory_consumption to 256.' });

  return {
    settings,
    notes,
    untouched: [
      { key: 'listen.backlog', why: 'On Linux, PHP-FPM already uses the largest queue the kernel allows.' },
      { key: 'request_terminate_timeout', why: 'Useful against stuck requests, but it can also cut off long imports and uploads.' },
      { key: 'memory_limit', why: 'A per-request safety limit that depends on your app, not your hardware.' },
    ],
    steps: [
      install(s, fileName, path),
      { title: 'Check it for mistakes', body: 'It should say the test is successful.', code: `${su(s)} ${binary} -t` },
      { title: 'Apply it', body: 'Requests in progress may be cut off, so pick a quiet moment.', code: service(s, 'restart', unit) },
      { title: 'Check that it worked', body: 'Prints the settings PHP-FPM is using.', code: `${su(s)} ${binary} -tt 2>&1 | grep 'pm'` },
      { title: 'To undo it', body: 'Remove the file and restart.', code: `${su(s)} rm -f ${path}\n${service(s, 'restart', unit)}` },
    ],
    fileName,
    cmdPath: path,
    format: {
      path,
      comment: ';',
      header: '[www]',
      sections: [['processes', 'Processes']],
    },
  };
}
