// Plain assertions with no framework. Run with `node tests/engine.test.js`,
// or open tests/index.html through a local web server.

import { QUESTIONS, defaults, sanitize, effective } from '../js/questions.js';
import { generate, renderText, modulesFor, SECTIONS, listenBacklog } from '../js/engine.js';
import { generateAll } from '../js/programs/index.js';
import { memoryPlan } from '../js/memory.js';
import { parseDetection } from '../js/detect.js';
import { steps, heredoc } from '../js/install.js';

const results = [];
const test = (name, fn) => {
  try { fn(); results.push([name, null]); } catch (e) { results.push([name, e.message]); }
};
const ok = (cond, msg) => { if (!cond) throw new Error(msg); };
const eq = (a, b, msg = '') => ok(JSON.stringify(a) === JSON.stringify(b), `${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

const conf = (over = {}) => {
  const r = generate({ ...defaults(), ...over });
  return Object.fromEntries(r.settings.map((x) => [x.key, x.value]));
};
const ALL = QUESTIONS.find((q) => q.id === 'programs').options.map(([id]) => id);
const all = (over = {}) => generateAll(effective({ ...defaults(), programs: ALL, ...over }));
const file = (id, over = {}) => all({ programs: [id], ...over }).files.find((f) => f.id === id);
const values = (f) => Object.fromEntries(f.settings.map((x) => [x.key, x.value]));
const last = (v) => Number(v.split(' ').pop());

// Every combination of the answers that matter most.
function* combos() {
  const v = (id) => QUESTIONS.find((q) => q.id === id).options.map(([x]) => x);
  for (const role of v('role')) for (const kernel of ['3.10', '4.18', '5.4', '6.8', '6.18', '7.3'])
    for (const ram of [0.25, 1, 8, 128, 2048]) for (const speed of v('speed'))
      for (const distance of v('distance')) for (const conns of v('conns'))
        for (const security of v('security')) for (const extras of [[], v('extras')])
          yield { ...defaults(), role, kernel, ram, speed, distance, conns, security, extras };
}

test('every combination gives sane, well-formed settings', () => {
  const sections = new Set(SECTIONS.map(([id]) => id));
  for (const s of combos()) {
    const where = JSON.stringify(s);
    const bytes = s.ram * 1024 ** 3;
    const { settings } = generate(s);
    for (const x of settings) {
      ok(/^[a-z0-9_.-]+$/.test(x.key), `bad key ${x.key}`);
      ok(/^[a-z0-9_ -]+$/.test(x.value), `bad value ${x.key}=${x.value} ${where}`);
      ok(x.why && x.def && (x.doc || x.key.startsWith('dev.')) && sections.has(x.section), `incomplete ${x.key}`);
      for (const n of x.value.split(' ').map(Number)) ok(Number.isNaN(n) || n <= 2147483647 || x.key.startsWith('vm.dirty'), `overflow ${x.key}`);
      if (x.key === 'vm.min_free_kbytes') ok(x.value * 1024 <= bytes * 0.011, `min_free too high ${where}`);
      if (x.key === 'vm.dirty_bytes') ok(Number(x.value) < bytes * 0.2, `dirty_bytes too high ${where}`);
      if (/tcp_[rw]mem$/.test(x.key)) ok(last(x.value) > last(x.def), `${x.key} lowers the default ${where}`);
    }
    const fwd = settings.findIndex((x) => x.key === 'net.ipv4.ip_forward');
    ok(fwd <= 0, 'ip_forward must be first');
  }
});

test('keys only appear on kernels that have them', () => {
  const old = conf({ kernel: '3.10', security: 'hardened', role: 'latency', swap: 'zram', speed: '10000', ram: 64 });
  for (const k of ['net.ipv4.tcp_congestion_control', 'vm.compaction_proactiveness', 'vm.watermark_scale_factor',
    'kernel.unprivileged_bpf_disabled', 'kernel.io_uring_disabled', 'dev.tty.ldisc_autoload',
    'net.core.netdev_budget_usecs', 'fs.protected_regular']) ok(!(k in old), `${k} on 3.10`);
  eq(old['vm.swappiness'], '100');
  eq(conf({ swap: 'zram' })['vm.swappiness'], '180');
});

test('buffers follow bandwidth and distance', () => {
  const wan = conf({ speed: '10000', distance: 'world', ram: 64 });
  eq(last(wan['net.ipv4.tcp_rmem']), 512 * 1024 * 1024);
  ok(!('net.ipv4.tcp_rmem' in conf({ speed: '1000', distance: 'lan' })), 'LAN at 1 Gbps needs no change');
  ok(!('net.ipv4.tcp_rmem' in conf({ speed: '100', distance: 'world', kernel: '6.16' })), '6.16 default is enough');
});

test('bittorrent servers get UDP buffers for uTP', () => {
  const c = conf({ role: 'torrent', speed: '100', distance: 'region' });
  ok(Number(c['net.core.rmem_max']) >= 4194304 && Number(c['net.core.wmem_max']) >= 4194304);
  eq(c['vm.vfs_cache_pressure'], '50');
  ok(!('net.core.rmem_max' in conf({ role: 'torrent', speed: '100', distance: 'region', kernel: '6.18' })), '6.18 default is enough');
});

test('somaxconn is left alone when the default is enough', () => {
  eq(conf({ kernel: '5.3' })['net.core.somaxconn'], '4096');
  ok(!('net.core.somaxconn' in conf({ kernel: '5.4' })));
  eq(conf({ conns: 'xl' })['net.core.somaxconn'], '65535');
});

test('kubernetes nodes get what the kubelet expects', () => {
  const c = conf({ role: 'containers', extras: ['k8s'], conns: 'l' });
  eq([c['vm.overcommit_memory'], c['kernel.panic'], c['kernel.panic_on_oops']], ['1', '10', '1']);
  eq(c['net.ipv4.ip_local_reserved_ports'], '30000-32767');
  ok(!('net.ipv4.conf.all.rp_filter' in c) && !('net.netfilter.nf_conntrack_max' in c));
  eq(modulesFor(generate({ ...defaults(), role: 'containers', extras: ['k8s'] }).settings), ['br_netfilter']);
});

test('containers only get settings from their own namespace', () => {
  const keys = Object.keys(conf({ platform: 'container', role: 'db', conns: 'l', security: 'hardened' }));
  ok(keys.length > 0);
  ok(keys.every((k) => /^net\.ipv[46]\./.test(k) || k === 'net.core.somaxconn'), keys.join());
});

test('optional settings stay out of the file until switched on', () => {
  const r = file('redis', { cores: 16 });
  ok(!renderText(r).includes('io-threads'));
  ok(renderText(r, { overrides: { 'redis:io-threads': true } }).includes('io-threads 8'));
  ok(!renderText(generate(defaults()), { overrides: { 'kernel.panic': false } }).includes('kernel.panic'));
});

test('file output is clean', () => {
  const text = renderText(generate({ ...defaults(), role: 'router' }), { comments: false });
  ok(text.endsWith('\n') && !text.includes('undefined') && !text.includes('NaN'));
  for (const line of text.split('\n')) ok(line === '' || /^#/.test(line) || /^[a-z0-9_.-]+ = [a-z0-9_ -]+$/.test(line), line);
  ok(heredoc(text).endsWith('\nSYSCTL_ONLINE'));
});

test('untrusted state cannot inject anything', () => {
  const s = sanitize({ role: 'x\nkernel.panic=1', kernel: '6.1\nSYSCTL_ONLINE\nrm', ram: 'NaN', extras: 'redis,evil', speed: '1' });
  eq([s.role, s.kernel, s.ram, s.extras, s.programs, s.speed], ['general', '6.1', 8, [], ['redis'], '1000']);
  for (const bad of ['../../etc/x', 'a b', 'a;reboot', 'a\nb', '$(id)', '-x', '']) eq(sanitize({ svName: bad }).svName, 'myapp', bad);
  eq(sanitize({ svName: 'qbittorrent-nox@me.service' }).svName, 'qbittorrent-nox@me');
});

test('red hat systems are not moved off strict reverse-path filtering', () => {
  ok(!('net.ipv4.conf.all.rp_filter' in conf({ distro: 'rhel' })));
  eq(conf({ distro: 'rhel', security: 'hardened' })['net.ipv4.conf.all.rp_filter'], '1');
  eq(conf({ distro: 'rhel', role: 'router' })['net.ipv4.conf.all.rp_filter'], '2');
});

test('every program file is well formed on every kind of machine', () => {
  const options = (id) => QUESTIONS.find((q) => q.id === id).options.map(([x]) => x);
  // Walk each program's own choices together, rather than every combination.
  const own = QUESTIONS.filter((q) => /^(pg|my|rd|ng|php|zfs|sv)[A-Z]/.test(q.id) && q.type === 'radio');
  for (const ram of [0.5, 1, 4, 32, 512]) for (const cores of [1, 4, 64]) for (const storage of options('storage'))
    for (const distro of options('distro')) for (const role of ['general', 'db', 'vmhost', 'file']) for (const conns of options('conns'))
      for (let i = 0; i < 3; i++) {
        const picks = Object.fromEntries(own.map((q) => [q.id, q.options[i % q.options.length][0]]));
        const { files, plan } = all({ ram, cores, storage, distro, role, conns, ...picks });
        const where = JSON.stringify({ ram, cores, storage, distro, role, conns, i });
        if (ram >= 1) ok(!plan.over, `over budget ${where}`);
        for (const f of files) {
          const text = renderText(f);
          ok(!/undefined|NaN|Infinity|null|\be\+/.test(text), `bad text in ${f.id} ${where}`);
          ok(f.fileName && f.stepsFor(f.settings).every((x) => x.title && x.body && x.code && !/undefined|null/.test(x.code.replace(/\/dev\/null|is not null/g, ''))), `bad steps ${f.id} ${where}`);
          ok(new Set(f.settings.map((x) => x.key)).size === f.settings.length, `duplicate key in ${f.id}`);
          for (const x of f.settings) ok((x.value !== x.def || f.id === 'sysctl' || f.id === 'php') && x.why && x.def && (x.doc || x.key.startsWith('dev.')) && (f.format?.sections ?? SECTIONS).some(([id]) => id === x.section), `${f.id} ${x.key}=${x.value} default ${x.def}`);
        }
      }
});

test('memory amounts you enter are respected, and overcommitting is flagged', () => {
  const p = memoryPlan({ ...defaults(), ram: 16, programs: ['postgres', 'redis'], pgMem: 8 });
  eq(p.items.find((x) => x.id === 'postgres').mb, 8192);
  ok(!p.over && memoryPlan({ ...defaults(), ram: 8, programs: ['postgres'], pgMem: 12 }).over);
});

test('postgres sizes look right on a dedicated server', () => {
  const c = values(file('postgres', { role: 'db', ram: 64, cores: 16, pgVersion: '17' }));
  ok(c.shared_buffers === '16GB' || /^(14|15|16)\d{3}MB$/.test(c.shared_buffers), c.shared_buffers);
  eq([c.random_page_cost, c.effective_io_concurrency, c.jit, c.max_parallel_workers], ['1.1', '200', 'off', '16']);
  ok(!('jit' in values(file('postgres', { pgVersion: '19' }))));
});

test('postgres huge pages match the kernel file', () => {
  const { files } = all({ programs: ['postgres'], role: 'db', ram: 64, pgHuge: 'on' });
  const pages = Number(values(files[0])['vm.nr_hugepages']);
  const sb = values(files[1]).shared_buffers;
  const mb = sb.endsWith('GB') ? parseInt(sb, 10) * 1024 : parseInt(sb, 10);
  ok(pages * 2 > mb * 1.03 && pages * 2 < mb * 1.1, `${pages} pages for ${sb}`);
  ok(!('vm.nr_hugepages' in values(all({ programs: [], pgHuge: 'on' }).files[0])), 'hidden answers must not count');
});

test('mysql uses the right names and units for each version', () => {
  const v = (f, o) => values(file('mysql', { ram: 16, role: 'db', myFlavor: f, ...o }));
  ok('innodb_log_file_size' in v('mariadb') && 'innodb_redo_log_capacity' in v('mysql84') && 'loose_innodb_redo_log_capacity' in v('mysql80'));
  eq(v('mysql84', { storage: 'hdd' }).innodb_io_capacity, '200');
  ok(!('innodb_io_capacity' in v('mysql84', { storage: 'nvme' })) && !('sync_binlog' in v('mariadb', { mySafe: 'relaxed' })));
});

test('backlogs agree with the kernel file', () => {
  const { files } = all({ conns: 'l', role: 'web' });
  const kernel = values(files[0])['net.core.somaxconn'];
  eq(values(files.find((f) => f.id === 'redis'))['tcp-backlog'], kernel);
  eq(String(listenBacklog({ conns: 'l' })), kernel);
});

test('php process counts are consistent', () => {
  for (const ram of [0.5, 1, 2, 8, 64, 512]) for (const cores of [1, 2, 32]) {
    const c = values(file('php', { ram, cores }));
    const n = (k, d) => Number(c[`pm.${k}`] ?? d);
    ok(n('min_spare_servers') <= n('start_servers') && n('start_servers') <= n('max_spare_servers') && n('max_spare_servers') <= n('max_children'), JSON.stringify(c));
  }
});

test('zfs limits are never low enough to be ignored', () => {
  for (const ram of [0.5, 4, 64, 2048]) for (const role of ['general', 'vmhost']) for (const zfsMem of [null, 0.05]) {
    const bytes = Number(values(file('zfs', { ram, role, zfsMem })).zfs_arc_max);
    ok(bytes > (ram * 1024 ** 3) / 32 && bytes >= 64 * 1024 ** 2, `${ram} ${bytes}`);
  }
});

test('detection output is understood', () => {
  const { answers } = parseDetection('distro=ubuntu debian\nkernel=6.8.0-45-generic\ncpus=12\nvirt=none\nmem_kb=65743212\nswap=/dev/zram0\nnodes=2\ndisk=sda 1\ndisk=nvme0n1 0\nnic=-1\nnic=10000\nipv6=yes\nend=1');
  eq(answers, { distro: 'debian', kernel: '6.8', cores: 12, platform: 'metal', ram: 63, swap: 'zram', numa: '2', storage: 'nvme', speed: '10000', ipv6: true });
  const vps = parseDetection('distro=rocky rhel centos fedora\nkernel=5.14.0\nvirt=kvm\nmem_kb=980000\nnodes=1\ndisk=vda 1\nnic=-1').answers;
  eq([vps.distro, vps.platform, vps.ram, vps.swap, vps.storage, vps.speed], ['rhel', 'vm', 1, 'none', undefined, undefined]);
  eq(parseDetection('nonsense').found, []);
});

test('instructions match the distribution', () => {
  ok(steps({ distro: 'debian' }, []).some((s) => s.code === 'sudo sysctl --system'));
  ok(steps({ distro: 'alpine' }, []).every((s) => !s.code.includes('sudo')));
  ok(steps({ distro: 'arch' }, ['nf_conntrack']).some((s) => s.code.includes('modprobe -a nf_conntrack')));
});

export const failed = results.filter(([, e]) => e);
export const report = results.map(([n, e]) => (e ? `FAIL  ${n}\n      ${e}` : `ok    ${n}`)).join('\n');
(globalThis.console?.log ?? globalThis.print)(`${report}\n${failed.length ? `${failed.length} failed` : 'all passed'}`);
if (failed.length && globalThis.process?.exit) globalThis.process.exit(1);
