import { FILE, collector, clamp, install, service, su } from './common.js';
import { share } from '../memory.js';
import { PEAK_CONNS, listenBacklog } from '../engine.js';

export function generate(s, plan) {
  const { settings, set } = collector('redis');
  const valkey = s.rdFlavor === 'valkey';
  const name = valkey ? 'Valkey' : 'Redis';
  const cache = s.rdUse === 'cache';
  const doc = { doc: valkey ? 'https://valkey.io/topics/valkey.conf/' : 'https://redis.io/docs/latest/operate/oss_and_stack/management/config/' };

  // Saving forks the process, and pages changed meanwhile exist twice.
  const saves = s.rdSave !== 'none';
  const mb = Math.floor(share(plan, 'redis') * (saves ? 0.6 : 0.85));
  set('memory', 'maxmemory', `${mb}mb`, 'no limit',
    saves
      ? `Stops ${name} growing until the system kills it. The rest of its share is kept free, because saving to disk can briefly need up to twice the memory.`
      : `Stops ${name} growing until the system kills it. The rest of its share covers overhead.`, doc);
  if (cache) {
    set('memory', 'maxmemory-policy', 'allkeys-lru', 'noeviction', 'When memory is full, removes the entries that have gone unused the longest. The default refuses new writes instead.', doc);
    if (!valkey) {
      set('memory', 'lazyfree-lazy-eviction', 'yes', 'no', 'Frees the memory of removed entries in the background, so large ones do not hold up other requests.', doc);
      set('memory', 'lazyfree-lazy-expire', 'yes', 'no', 'Does the same for entries that expire.', doc);
    }
  }

  if (s.rdSave === 'none') {
    set('saving', 'save', '""', '3600 1 300 100 60 10000', 'Turns off snapshots. Everything is lost on a restart.', doc);
  } else if (s.rdSave === 'aof') {
    set('saving', 'appendonly', 'yes', 'no', 'Logs every change and writes the log to disk once a second.', doc);
  }

  if (PEAK_CONNS[s.conns] >= 100_000) {
    set('network', 'tcp-backlog', listenBacklog(s), 511, 'A longer queue for new connections. Matches net.core.somaxconn in the sysctl file, which caps it.', doc);
  }
  if (s.cores >= 8) {
    set('network', 'io-threads', clamp(Math.floor(s.cores / 2), 4, 8), 1, 'Optional, off by default. Uses extra CPU cores for network traffic. Only worth it if one core is constantly at 100%.', { ...doc, optional: true });
  }

  const unit = valkey ? (s.distro === 'debian' ? 'valkey-server' : 'valkey') : s.distro === 'debian' ? 'redis-server' : 'redis';
  const dir = valkey ? '/etc/valkey' : '/etc/redis';
  const main = s.distro === 'alpine' && !valkey ? '/etc/redis.conf' : `${dir}/${valkey ? 'valkey' : 'redis'}.conf`;
  const fileName = `${FILE}.conf`;
  const path = `${s.distro === 'alpine' && !valkey ? '/etc' : dir}/${s.distro === 'alpine' && !valkey ? `redis-${fileName}` : fileName}`;
  const cli = valkey ? 'valkey-cli' : 'redis-cli';

  const notes = [];
  if (!cache) notes.push({ title: 'Watch its memory use', body: `When ${name} reaches the limit it refuses new writes, because you said nothing may be thrown away. Set up an alert well before that.` });
  if (!s.rdSave || s.rdSave === 'none') notes.push({ title: 'Nothing is saved', body: 'This only stops new snapshots. If an old snapshot file exists, it is still loaded at the next start.' });
  if (s.rdSave === 'aof') notes.push({ title: 'Turning on the log with existing data', body: `If ${name} already holds data you need, first run ${cli} config set appendonly yes while it is running. Restarting with only the file changed can start it empty.` });

  return {
    settings,
    notes,
    untouched: [
      { key: 'maxclients', why: 'The default of 10,000 is plenty for most uses. Connection pools in your app help more than raising it.' },
      { key: 'appendfsync always', why: 'Waits for the disk on every write, which makes it many times slower.' },
      { key: 'protected-mode no', why: 'Found in many guides. It can open your data to the whole network without a password.' },
    ],
    steps: [
      install(s, fileName === path.split('/').pop() ? fileName : path.split('/').pop(), path),
      { title: `Tell ${name} to read it`, body: 'Adds one line to the end of the main file, unless it is already there. It has to be last, because later settings win. If your main file is somewhere else, change the path.', code: `${su(s)} grep -q 'include ${path}' ${main} || echo 'include ${path}' | ${su(s)} tee -a ${main}` },
      { title: `Restart ${name}`, body: 'This disconnects clients for a moment.', code: service(s, 'restart', unit) },
      { title: 'Check that it worked', body: 'Should show the limit in bytes. Add your password with -a if you use one.', code: `${cli} config get 'maxmemory*'` },
      { title: 'To undo it', body: 'Remove the include line and the file, then restart.', code: `${su(s)} sed -i '\\#include ${path}#d' ${main}\n${su(s)} rm -f ${path}\n${service(s, 'restart', unit)}` },
    ],
    fileName: path.split('/').pop(),
    cmdPath: path,
    format: {
      path,
      sections: [['memory', 'Memory'], ['saving', 'Saving to disk'], ['network', 'Network and CPU']],
      line: () => ['', ' ', ''],
    },
  };
}
