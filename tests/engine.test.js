// Plain assertions with no framework. Run with `node tests/engine.test.js`,
// or open tests/index.html through a local web server.

import { QUESTIONS, defaults, sanitize } from '../js/questions.js';
import { generate, renderText, modulesFor, SECTIONS } from '../js/engine.js';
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
  const r = generate({ ...defaults(), role: 'db', extras: ['postgres'], ram: 64 });
  ok(!renderText(r).includes('nr_hugepages'));
  ok(renderText(r, { overrides: { 'vm.nr_hugepages': true } }).includes('vm.nr_hugepages = '));
  ok(!renderText(r, { overrides: { 'kernel.panic': false } }).includes('kernel.panic'));
});

test('file output is clean', () => {
  const text = renderText(generate({ ...defaults(), role: 'router' }), { comments: false });
  ok(text.endsWith('\n') && !text.includes('undefined') && !text.includes('NaN'));
  for (const line of text.split('\n')) ok(line === '' || /^#/.test(line) || /^[a-z0-9_.-]+ = [a-z0-9_ -]+$/.test(line), line);
  ok(heredoc(text).endsWith('\nSYSCTL_ONLINE'));
});

test('untrusted state cannot inject anything', () => {
  const s = sanitize({ role: 'x\nkernel.panic=1', kernel: '6.1\nSYSCTL_ONLINE\nrm', ram: 'NaN', extras: 'redis,evil', speed: '1' });
  eq([s.role, s.kernel, s.ram, s.extras, s.speed], ['general', '6.1', 8, ['redis'], '1000']);
});

test('red hat systems are not moved off strict reverse-path filtering', () => {
  ok(!('net.ipv4.conf.all.rp_filter' in conf({ distro: 'rhel' })));
  eq(conf({ distro: 'rhel', security: 'hardened' })['net.ipv4.conf.all.rp_filter'], '1');
  eq(conf({ distro: 'rhel', role: 'router' })['net.ipv4.conf.all.rp_filter'], '2');
});

test('detection output is understood', () => {
  const { answers } = parseDetection('distro=ubuntu debian\nkernel=6.8.0-45-generic\nvirt=none\nmem_kb=65743212\nswap=/dev/zram0\nnodes=2\ndisk=sda 1\ndisk=nvme0n1 0\nnic=-1\nnic=10000\nipv6=yes\nend=1');
  eq(answers, { distro: 'debian', kernel: '6.8', platform: 'metal', ram: 63, swap: 'zram', numa: '2', storage: 'nvme', speed: '10000', ipv6: true });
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
