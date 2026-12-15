import { FILE, collector, clamp, install, service, su } from './common.js';
import { share } from '../memory.js';

const DOCS = 'https://www.postgresql.org/docs/current/runtime-config-';
const size = (mb) => (mb % 1024 === 0 ? `${mb / 1024}GB` : `${mb}MB`);

// PostgreSQL's share includes the file cache it leans on, so shared_buffers is
// about 30% of the share. That lands near the usual 25% of RAM on a dedicated
// server. The kernel file needs the same number to reserve huge pages.
export function postgresSharedBuffers(s, plan) {
  const mb = share(plan, 'postgres') * 0.3;
  return mb >= 1024 ? Math.floor(mb / 256) * 256 : Math.max(32, Math.floor(mb / 16) * 16);
}

export function generate(s, plan) {
  const { settings, set } = collector('postgres');
  const version = Number(s.pgVersion);
  const mem = share(plan, 'postgres');
  const buffers = postgresSharedBuffers(s, plan);
  const work = s.pgWork;
  const flash = s.storage === 'ssd' || s.storage === 'nvme';
  const query = { doc: `${DOCS}query.html` };
  const resource = { doc: `${DOCS}resource.html` };
  const wal = { doc: `${DOCS}wal.html` };

  if (s.pgConns !== 100) {
    set('conn', 'max_connections', s.pgConns, 100, 'The most clients that can connect at once. Each one is a separate process.', { doc: `${DOCS}connection.html` });
  }

  if (buffers !== 128) {
    set('memory', 'shared_buffers', size(buffers), '128MB', 'PostgreSQL\'s own cache. The rest of its share is left for the system\'s file cache, which it also relies on.', resource);
  }
  const cache = Math.floor(mem * 0.8);
  set('memory', 'effective_cache_size', size(cache), '4GB', 'Tells the query planner how much data is likely to be cached. It reserves nothing, but a wrong guess leads to slow query plans.', query);

  const perQuery = Math.floor(clamp((mem - buffers) / (s.pgConns * 3) / (work === 'mixed' ? 2 : 1), 0, work === 'dw' ? 1024 : 256));
  if (perQuery > 4) {
    set('memory', 'work_mem', size(perQuery), '4MB', 'Memory for each sort or join before it spills to disk. One query can use several of these, so this is sized for a full set of connections.', resource);
  }
  const maintenance = Math.floor(clamp(mem / (work === 'dw' ? 8 : 16), 16, 2048));
  if (maintenance > 64) {
    set('memory', 'maintenance_work_mem', size(maintenance), '64MB', 'Memory for building indexes and for vacuum, which cleans up old rows. Up to three automatic vacuums can each use this much.', resource);
  }

  const [minWal, maxWal] = { web: [1, 4], oltp: [2, 8], dw: [4, 16], mixed: [1, 4] }[work];
  set('wal', 'max_wal_size', `${maxWal}GB`, '1GB', `Lets more changes build up between checkpoints, so disk writes are spread out. Needs about ${maxWal} GB of free disk, and recovery after a crash takes longer.`, wal);
  set('wal', 'min_wal_size', `${minWal}GB`, '80MB', 'Keeps log files ready for reuse instead of deleting and recreating them.', wal);

  if (flash) {
    set('planner', 'random_page_cost', '1.1', '4.0', 'The default assumes a spinning disk. On flash storage, random reads cost about the same as sequential ones, so indexes should be used more.', query);
    if (version < 18) {
      set('planner', 'effective_io_concurrency', 200, 1, 'Lets PostgreSQL ask flash storage for many blocks at once.', resource);
    }
  }
  if (work === 'dw') {
    set('planner', 'default_statistics_target', 500, 100, 'Collects more detail about your data, so the planner makes better choices for large queries. ANALYZE takes longer.', query);
  }
  if (version < 19 && (work === 'web' || work === 'oltp')) {
    set('planner', 'jit', 'off', 'on', 'Compiling queries only pays off for long reports and can slow down short ones. PostgreSQL 19 turns it off by default.', query);
  }

  if (s.cores > 8) {
    set('cpu', 'max_worker_processes', s.cores, 8, 'Allows one background worker per CPU core.', resource);
    set('cpu', 'max_parallel_workers', s.cores, 8, 'How many of those can help with queries.', resource);
  }
  const gather = work === 'dw' ? clamp(Math.floor(s.cores / 2), 1, 16) : s.cores < 4 ? 1 : 2;
  if (gather !== 2) {
    set('cpu', 'max_parallel_workers_per_gather', gather, 2,
      gather > 2 ? 'Lets one large query use up to half of your CPU cores.' : 'Keeps a single query from taking over a small machine.', resource);
  }
  const builders = clamp(Math.floor(s.cores / 2), 1, 4);
  if (builders > 2) {
    set('cpu', 'max_parallel_maintenance_workers', builders, 2, 'Builds indexes with more CPU cores.', resource);
  }
  if (version === 18 && s.cores >= 16) {
    set('cpu', 'io_workers', clamp(Math.floor(s.cores / 4), 4, 32), 3, 'More processes for reading from disk in the background. PostgreSQL 19 adjusts this by itself.', resource);
  }

  // Debian keeps config outside the data directory and reads a conf.d folder.
  const debian = s.distro === 'debian';
  const fileName = `99-${FILE}.conf`;
  const ask = `"$(${su(s)} -u postgres psql -XtAc 'show config_file')"`;
  const path = debian ? `/etc/postgresql/${version}/main/conf.d/${fileName}` : `"$(dirname ${ask})/${fileName}"`;
  const unit = debian ? `postgresql@${version}-main` : 'postgresql';

  const notes = [];
  if (perQuery <= 4) {
    notes.push({ title: 'That is a lot of connections for this much memory', body: 'There is no room to give each query more than the default 4 MB. A connection pooler such as PgBouncer lets many clients share a few connections, and usually makes everything faster.' });
  }
  if (s.pgHuge === 'on') {
    notes.push({ title: 'Apply the kernel file first', body: `The sysctl file reserves the huge pages, and PostgreSQL only looks for them when it starts. If they are missing it falls back to normal memory. To get the exact number, stop PostgreSQL and run postgres -C shared_memory_size_in_huge_pages with your data directory.` });
  }
  notes.push({ title: 'Earlier changes may win', body: 'Anything set with ALTER SYSTEM overrides this file. Those settings are in postgresql.auto.conf.' });

  const steps = [install(s, fileName, path)];
  if (!debian) {
    steps.push({
      title: 'Tell PostgreSQL to read it',
      body: 'Adds one line to the end of postgresql.conf, unless it is already there.',
      code: `C=${ask}\n${su(s)} grep -q '${fileName}' "$C" || echo "include '${fileName}'" | ${su(s)} tee -a "$C"`,
    });
  }
  steps.push(
    {
      title: 'Check it for mistakes',
      body: 'PostgreSQL reads the file without applying it. No rows means no errors.',
      code: `${su(s)} -u postgres psql -c "select name, setting, error from pg_file_settings where error is not null and error <> 'setting could not be applied'"`,
    },
    { title: 'Restart PostgreSQL', body: 'This disconnects everyone for a few seconds. If your service has a different name, find it with systemctl list-units "postgresql*".', code: service(s, 'restart', unit) },
    { title: 'Check that it worked', body: 'Shows the values in use.', code: `${su(s)} -u postgres psql -c "select name, current_setting(name) from pg_settings where sourcefile like '%${FILE}%'"` },
    { title: 'To undo it', body: debian ? 'Remove the file and restart.' : 'Removes the include line and the file, then restarts. This works even if PostgreSQL will not start.', code: debian ? `${su(s)} rm -f ${path}\n${service(s, 'restart', unit)}` : `F="$(${su(s)} find /etc /var/lib -name ${fileName} 2>/dev/null | head -n 1)"\n${su(s)} sed -i "/${fileName}/d" "$(dirname "$F")/postgresql.conf"\n${su(s)} rm -f "$F"\n${service(s, 'restart', unit)}` },
  );

  return {
    settings,
    notes,
    untouched: [
      { key: 'fsync, full_page_writes', why: 'Turning these off makes writes faster, and can destroy the whole database if the power fails.' },
      { key: 'wal_buffers', why: 'PostgreSQL sizes this from shared_buffers by itself.' },
      { key: 'checkpoint_completion_target', why: 'Guides tell you to set it to 0.9, which has been the default since PostgreSQL 14.' },
      { key: 'autovacuum = off', why: 'Old rows would pile up until the database slows down and finally stops accepting writes.' },
    ],
    steps,
    fileName,
    cmdPath: path,
    format: {
      path: debian ? path : `${fileName}, next to postgresql.conf`,
      sections: [['conn', 'Connections'], ['memory', 'Memory'], ['wal', 'Write-ahead log'], ['planner', 'Storage and query planning'], ['cpu', 'CPU']],
    },
  };
}
