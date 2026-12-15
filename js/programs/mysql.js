import { FILE, collector, clamp, pow2floor, install, service, su } from './common.js';
import { share } from '../memory.js';

const size = (mb) => (mb % 1024 === 0 ? `${mb / 1024}G` : `${mb}M`);

export function generate(s, plan) {
  const { settings, set } = collector('mysql');
  const maria = s.myFlavor === 'mariadb';
  const old = s.myFlavor === 'mysql80';
  const mem = share(plan, 'mysql');
  const innodb = { doc: maria ? 'https://mariadb.com/docs/server/server-usage/storage-engines/innodb/innodb-system-variables' : 'https://dev.mysql.com/doc/refman/8.4/en/innodb-parameters.html' };
  const server = { doc: maria ? 'https://mariadb.com/docs/server/server-management/variables-and-modes/server-system-variables' : 'https://dev.mysql.com/doc/refman/8.4/en/server-system-variables.html' };

  // Leave room for the server itself and roughly 1 MB per connection.
  const room = Math.min(mem * 0.85, mem - 256 - s.myConns);
  // MySQL rounds the pool up to a multiple of 128 MB times its instances, so
  // round down first or it can end up larger than planned.
  const instances = maria ? 1 : old ? (room >= 1024 ? 8 : 1) : clamp(Math.min(Math.floor(room / 256), Math.floor(s.cores / 4)), 1, 64);
  const pool = Math.max(128, Math.floor(room / (128 * instances)) * 128 * instances);
  if (pool > 128) {
    set('memory', 'innodb_buffer_pool_size', size(pool), '128M', 'Where the database keeps tables and indexes in memory. This matters more than every other setting here.', innodb);
  }
  if (s.myConns !== 151) {
    set('memory', 'max_connections', s.myConns, 151, 'The most clients that can connect at once. Each busy one needs memory of its own.', server);
  }

  const [part, most] = { read: [0.125, 2048], mixed: [0.25, 4096], heavy: [0.5, 16384] }[s.myWrites];
  const log = pow2floor(clamp(pool * part, 256, most));
  const logWhy = `Room for recent changes before they must be written into the tables. A small log forces constant extra writes. Uses ${size(log)} of disk, and a larger one makes crash recovery slower.`;
  if (maria) set('disk', 'innodb_log_file_size', size(log), '96M', logWhy, innodb);
  // Unknown settings stop the server from starting. This one only exists since
  // 8.0.30, and the prefix turns the error into a warning on older versions.
  else set('disk', old ? 'loose_innodb_redo_log_capacity' : 'innodb_redo_log_capacity', size(log), '100M', logWhy, innodb);

  const capacity = { hdd: 200, sd: 200, net: 1000, ssd: 2000, nvme: 10000 }[s.storage];
  const capacityDefault = s.myFlavor === 'mysql84' ? 10000 : 200;
  if (capacity !== capacityDefault) {
    set('disk', 'innodb_io_capacity', capacity, capacityDefault,
      capacity < capacityDefault
        ? 'How many writes per second to use for background work. The default assumes a fast NVMe drive and can swamp slower storage.'
        : 'How many writes per second to use for background work. The default is sized for a single hard disk.', innodb);
  }
  if (old) {
    set('disk', 'innodb_flush_method', 'O_DIRECT', 'fsync', 'Skips the system\'s file cache, so data is not held in memory twice. Newer versions do this by default.', innodb);
  }
  if (!maria && s.storage === 'hdd') {
    set('disk', 'innodb_flush_neighbors', 1, 0, 'Writes neighbouring pages together, which saves hard disks from extra seeking.', innodb);
  }

  if (s.mySafe === 'relaxed') {
    set('safety', 'innodb_flush_log_at_trx_commit', 2, 1, 'Writes changes to disk once a second instead of at every commit. A power cut or system crash can lose about the last second of changes.', innodb);
    if (!maria) {
      set('safety', 'sync_binlog', 1000, 1, 'Does the same for the binary log. After a power cut, replicas may no longer match and need to be rebuilt.', { doc: 'https://dev.mysql.com/doc/refman/8.4/en/replication-options-binary-log.html' });
    }
  }

  const debian = s.distro === 'debian';
  const fileName = `zz-${FILE}.cnf`;
  const path = debian ? `/etc/mysql/${maria ? 'mariadb' : 'mysql'}.conf.d/${fileName}` : `/etc/my.cnf.d/${fileName}`;
  const unit = maria ? 'mariadb' : debian ? 'mysql' : 'mysqld';

  const notes = [];
  if (pool === 128 && room < 128) {
    notes.push({ title: 'Memory is very tight', body: 'There is not enough memory for the default 128 MB cache plus this many connections. Lower the number of connections, or give the database more memory.' });
  }
  if (old) notes.push({ title: 'MySQL 8.0 no longer gets security fixes', body: 'Its support ended in April 2026. Plan a move to 8.4.' });
  if (!debian && !maria) notes.push({ title: 'Check that the folder is being read', body: 'Oracle\'s own packages may not read /etc/my.cnf.d. If /etc/my.cnf has no !includedir /etc/my.cnf.d line, add one at the end.' });
  if (s.programs.includes('zfs')) notes.push({ title: 'Match the ZFS record size', body: 'The database works in 16 KB pages. Set recordsize=16K on its dataset before loading data, because existing files keep their old size.' });

  const steps = [install(s, fileName, path)];
  if (!maria) {
    steps.push({ title: 'Check it for mistakes', body: 'No output means the settings are valid. Do this before restarting, because a bad setting stops MySQL from starting.', code: `${su(s)} mysqld --validate-config` });
  }
  steps.push(
    { title: 'Restart the database', body: 'This disconnects everyone while it restarts.', code: service(s, 'restart', unit) },
    { title: 'Check that it worked', body: maria ? 'Shows the values in use. If the database did not start, look in its log with journalctl -u mariadb.' : 'Shows the values in use.', code: `${su(s)} ${maria ? 'mariadb' : 'mysql'} -e "show variables where variable_name in (${settings.map((x) => `'${x.key.replace('loose_', '')}'`).join(', ')})"` },
    { title: 'To undo it', body: 'Remove the file and restart.', code: `${su(s)} rm -f ${path}\n${service(s, 'restart', unit)}` },
  );

  return {
    settings,
    notes,
    untouched: [
      { key: 'query_cache_size', why: maria ? 'Off by default for good reason: it makes busy servers with several CPU cores slower.' : 'Removed in MySQL 8.0. Setting it stops the server from starting.' },
      { key: 'sort_buffer_size, join_buffer_size, read_buffer_size', why: 'Old guides raise these a lot. They are used per connection, so large values waste memory and can slow down simple queries.' },
      { key: 'innodb_doublewrite = 0', why: 'Protects tables from half-written pages after a power cut. Turning it off risks damage that cannot be repaired.' },
      ...(maria ? [] : [{ key: 'innodb_dedicated_server', why: 'Sizes memory by itself, but assumes nothing else runs on the machine.' }]),
    ],
    steps,
    fileName,
    cmdPath: path,
    format: {
      path,
      header: '[mysqld]',
      sections: [['memory', 'Memory and connections'], ['disk', 'Disk'], ['safety', 'Durability']],
    },
  };
}
