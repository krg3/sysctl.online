// Turns questionnaire answers into sysctl settings. Pure functions, no DOM.
//
// House rules:
//   - Leave a key out when the kernel default is already as good.
//   - Never emit a value that is lower than the default on that kernel
//     when the intent is to raise a limit.
//   - Every setting carries a reason a sysadmin can check.

import { parseKernel } from './questions.js';
import { postgresSharedBuffers } from './programs/postgres.js';
import { memoryPlan } from './memory.js';

export const FILE_NAME = '99-z-sysctl-online.conf';
export const FILE_PATH = `/etc/sysctl.d/${FILE_NAME}`;

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

const RTT_SECONDS = { lan: 0.001, region: 0.03, world: 0.15, sat: 0.6 };
export const PEAK_CONNS = { s: 1_000, m: 10_000, l: 100_000, xl: 1_000_000 };

export const SECTIONS = [
  ['forwarding', 'Packet forwarding'],
  ['memory', 'Memory and writeback'],
  ['limits', 'Files, processes and kernel limits'],
  ['buffers', 'Network buffers'],
  ['tcp', 'TCP behaviour'],
  ['queues', 'Connection and packet queues'],
  ['tables', 'Connection tracking and neighbour tables'],
  ['netsec', 'Network security'],
  ['kernsec', 'Kernel hardening'],
  ['reliability', 'Crash behaviour'],
];

const pow2ceil = (n) => 2 ** Math.ceil(Math.log2(n));
const pow2floor = (n) => 2 ** Math.floor(Math.log2(n));
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// The longest accept queue the kernel file will allow. Programs that set their
// own backlog must not exceed it.
export function listenBacklog(s) {
  const conns = PEAK_CONNS[s.conns];
  return conns >= 1_000_000 ? 65535 : conns >= 100_000 ? 16384 : 4096;
}

export function human(bytes) {
  if (bytes >= GiB) return `${+(bytes / GiB).toFixed(1)} GiB`;
  if (bytes >= MiB) return `${+(bytes / MiB).toFixed(1)} MiB`;
  return `${Math.round(bytes / KiB)} KiB`;
}

export function generate(s) {
  const settings = new Map();
  const set = (section, key, value, def, why, opts = {}) =>
    settings.set(key, { section, key, value: String(value), def: String(def), why, ...opts });

  const [kMajor, kMinor] = parseKernel(s.kernel) ?? [6, 8];
  const since = (maj, min) => kMajor > maj || (kMajor === maj && kMinor >= min);
  const has = (x) => s.extras.includes(x);
  const net = (x) => s.netopts.includes(x);
  const runs = (x) => s.programs.includes(x);
  const role = (...r) => r.includes(s.role);

  const ram = s.ram * GiB;
  const mbps = Number(s.speed);
  const conns = PEAK_CONNS[s.conns];
  const lan = s.distance === 'lan';
  const ipv6 = net('ipv6');

  const k8s = has('k8s');
  const containers = role('containers') || has('docker') || k8s;
  const forwards = role('router') || containers || has('vpn');
  const desktop = role('desktop', 'gaming');
  const server = !desktop;
  const busy = conns >= 10_000;

  // ---- Forwarding -------------------------------------------------------
  // Changing ip_forward resets other per-interface settings to host or router
  // defaults, so this section has to stay first in the file.
  if (forwards) {
    set('forwarding', 'net.ipv4.ip_forward', 1, 0,
      'Lets this machine pass traffic between interfaces, which routers, VPN gateways and container networks need. Changing it resets other network settings, so it comes first in the file.');
    if (ipv6 && (role('router') || has('vpn'))) {
      set('forwarding', 'net.ipv6.conf.all.forwarding', 1, 0,
        'The same for IPv6. With this on, the kernel stops accepting router advertisements, so see the note about accept_ra if your uplink is configured that way.');
    }
    if (k8s) {
      const why = 'Makes bridged pod traffic visible to iptables, which many Kubernetes network plugins rely on. Needs the br_netfilter module.';
      set('forwarding', 'net.bridge.bridge-nf-call-iptables', 1, '1 once loaded', why, { module: 'br_netfilter' });
      if (ipv6) set('forwarding', 'net.bridge.bridge-nf-call-ip6tables', 1, '1 once loaded', why, { module: 'br_netfilter' });
    }
  }

  // ---- Memory -----------------------------------------------------------
  if (s.swap === 'zram') {
    set('memory', 'vm.swappiness', since(5, 8) ? 180 : 100, 60,
      'zram swap is compressed memory, far faster than re-reading files from disk, so the kernel should use it readily.');
    set('memory', 'vm.page-cluster', 0, 3,
      'Reads one page at a time from swap. Read-ahead only helps on disks that seek.');
    if (since(4, 6)) {
      set('memory', 'vm.watermark_scale_factor', 125, 10,
        'Starts background reclaim earlier, so programs are less likely to stall waiting for free memory.');
    }
    if (since(5, 0)) {
      set('memory', 'vm.watermark_boost_factor', 0, 15000,
        'Turns off extra reclaim after fragmentation, which causes needless compression work with zram.');
    }
  } else if (s.swap === 'disk') {
    let v = null;
    if (role('db', 'latency')) v = 5;
    else if (role('vmhost') || s.storage === 'hdd' || s.storage === 'sd') v = 10;
    else if (server) v = 20;
    if (v !== null) {
      set('memory', 'vm.swappiness', v, 60,
        v === 5
          ? 'Keeps application memory in RAM and drops file cache first. Swap stays available as a safety net against running out of memory.'
          : 'Prefers dropping file cache over swapping out programs, while still letting idle memory move to swap.');
    }
  }

  // Writeback: fixed byte limits sized to how fast the storage can drain.
  {
    const base = { hdd: 256, ssd: 512, nvme: 1024, sd: 64, net: 256 }[s.storage] * MiB;
    const dirty = role('file') ? base * 4 : role('db', 'latency') ? base / 2 : base;
    if (dirty < ram * 0.18) {
      set('memory', 'vm.dirty_background_bytes', dirty / 4, '10% of available memory',
        `Starts writing to disk in the background once ${human(dirty / 4)} is waiting. This replaces the percentage-based vm.dirty_background_ratio.`);
      set('memory', 'vm.dirty_bytes', dirty, '20% of available memory',
        `Caps unwritten data at ${human(dirty)}. The default would allow about ${human(ram * 0.2)} here, which can freeze programs for a long time when it finally has to be written out.`);
    }
  }

  if (role('file', 'torrent') || (desktop && s.storage === 'hdd')) {
    set('memory', 'vm.vfs_cache_pressure', 50, 100,
      'Holds on to cached directory and file metadata longer, so listing and opening files needs fewer disk reads.');
  }

  if (mbps >= 10_000) {
    const kb = (mbps >= 100_000 ? 512 : mbps >= 40_000 ? 256 : 128) * KiB * (s.numa === '2' ? 2 : 1);
    if (kb * KiB <= ram * 0.01) {
      set('memory', 'vm.min_free_kbytes', kb, 'scales with memory',
        `Keeps ${human(kb * KiB)} free so a fast network card can always get memory for incoming packets. That is under 1% of your RAM.`);
    }
  }

  if (has('elastic') || role('gaming')) {
    set('memory', 'vm.max_map_count', 1048576, 65530,
      has('elastic')
        ? 'Elasticsearch and OpenSearch map many index files into memory and refuse to start in production when this is too low.'
        : 'Some Windows games under Proton crash or fail to start with the default limit.');
  } else if (containers) {
    set('memory', 'vm.max_map_count', 262144, 65530,
      'Containers share this limit setting with the host, and databases or search engines in containers often need more than the default.');
  }

  if (runs('redis') || k8s) {
    set('memory', 'vm.overcommit_memory', 1, 0,
      runs('redis')
        ? 'Redis forks to save its data. Without this, the fork can be refused even when there is enough memory, and the save fails.'
        : 'The value the kubelet expects. Kubernetes manages memory through requests and limits instead.');
  }

  if (runs('postgres') && s.pgHuge === 'on') {
    // Shared memory is shared_buffers plus a few percent of bookkeeping.
    const mb = postgresSharedBuffers(s, memoryPlan(s));
    const pages = Math.ceil((mb * 1.06 + 64) / 2);
    set('memory', 'vm.nr_hugepages', pages, 0,
      `Reserves ${human(pages * 2 * MiB)} of 2 MiB huge pages for PostgreSQL, to match its shared_buffers. Nothing else can use this memory, so update it if you change shared_buffers.`);
  }

  if (role('latency', 'gaming') && since(5, 9)) {
    set('memory', 'vm.compaction_proactiveness', 0, 20,
      'Stops background memory compaction, a source of random short stalls.');
  }
  if (role('latency')) {
    set('memory', 'vm.stat_interval', 10, 1,
      'Updates memory statistics every 10 seconds instead of every second, so CPUs are interrupted less.');
  }

  // ---- Limits -----------------------------------------------------------
  if (desktop || containers) {
    set('limits', 'fs.inotify.max_user_watches', s.ram < 4 ? 524288 : 1048576, since(5, 11) ? 'scales with memory' : 8192,
      'Editors, file sync tools and containers watch many files. Running out shows up as "no space left on device". Each watch uses about 1 KiB, only while active.');
    set('limits', 'fs.inotify.max_user_instances', containers ? 8192 : 1024, 128,
      'Raises how many programs per user can watch files at once. The default of 128 is easy to hit.');
  }
  if (role('db', 'vmhost') || runs('mysql')) {
    set('limits', 'fs.aio-max-nr', 1048576, 65536,
      'Allows more asynchronous disk requests system-wide. Databases and VM disks can use up the default, and nothing is reserved up front.');
  }
  if (conns >= 1_000_000) {
    set('limits', 'fs.nr_open', 2097152, 1048576,
      'Each connection uses a file descriptor. This raises the most a single process may be granted. You still need to raise the service\'s own limit.');
  }
  if (containers) {
    set('limits', 'kernel.pid_max', 4194304, '32768, or 4194304 with systemd',
      'Every container process and thread uses an ID on the host. Needs a 64-bit system.');
    set('limits', 'kernel.keys.maxkeys', 2000, 200,
      'Container runtimes create a kernel keyring per container, and the default quota runs out on busy hosts.');
  }
  if (role('db')) {
    set('limits', 'kernel.sched_autogroup_enabled', 0, '1 on most distributions',
      'Autogrouping is meant for desktops. On a database server it can give one session as much CPU time as the whole database.');
    if (s.numa === '2' && s.platform === 'metal') {
      set('limits', 'kernel.numa_balancing', 0, 1,
        'Stops the kernel moving memory between CPU sockets on its own. Large shared buffers are used from every socket, so the moves cost more than they save.');
    }
  }
  if (role('latency')) {
    set('limits', 'kernel.nmi_watchdog', 0, '1 on physical x86',
      'Removes a periodic interrupt on every CPU. You lose automatic detection of hard CPU lockups.');
  }
  if (role('gaming') && since(6, 2)) {
    set('limits', 'kernel.split_lock_mitigate', 0, 1,
      'Some games use a slow kind of memory access that the kernel deliberately throttles. This removes the throttle. x86 only.');
  }

  // ---- Network buffers --------------------------------------------------
  // Max buffer = twice the bandwidth-delay product, since the kernel gives
  // only part of the buffer to the advertised window.
  {
    const bdp = ((mbps * 1e6) / 8) * RTT_SECONDS[s.distance];
    const cap = clamp(pow2floor(ram / (conns >= 100_000 ? 256 : 64)), 4 * MiB, GiB);
    const target = Math.min(pow2ceil(Math.max(bdp * 2, MiB)), cap);
    const rmemDefault = Math.min(since(6, 16) ? 32 * MiB : 6 * MiB, ram / 128);
    const wmemDefault = Math.min(4 * MiB, ram / 128);
    const sized = `Filling your link at this distance takes about ${human(bdp)} in flight${target === cap && bdp * 2 > cap ? ', limited here to suit your memory' : ''}.`;

    if (target > rmemDefault) {
      set('buffers', 'net.ipv4.tcp_rmem', `4096 131072 ${target}`, `4096 131072 ${rmemDefault}`,
        `Lets a single TCP connection buffer up to ${human(target)} when receiving. ${sized} Buffers only grow when a connection needs them.`);
    }
    if (target > wmemDefault) {
      set('buffers', 'net.ipv4.tcp_wmem', `4096 16384 ${target}`, `4096 16384 ${wmemDefault}`,
        `The same ceiling for sending, up to ${human(target)}.`);
    }

    const sockDefault = since(6, 18) ? 4 * MiB : 212992;
    let sock = Math.min(target, 256 * MiB);
    if (role('torrent')) sock = Math.max(sock, 4 * MiB);
    if (has('quic')) sock = Math.max(sock, 7_500_000);
    if (sock > sockDefault && (has('quic') || role('torrent') || sock >= 8 * MiB || mbps >= 10_000)) {
      const why = has('quic')
        ? 'QUIC runs over UDP, which does not resize its own buffers. This lets HTTP/3 servers and clients ask for the size they need.'
        : role('torrent')
        ? 'Most BitTorrent traffic uses uTP, which runs over UDP and sends every peer through the same few sockets. The default buffer can overflow and drop packets. Transmission, for example, asks for 4 MiB.'
        : 'The most a program may request for itself. TCP sizes its own buffers without this, but transfer tools and UDP programs depend on it.';
      set('buffers', 'net.core.rmem_max', sock, sockDefault, why);
      set('buffers', 'net.core.wmem_max', sock, sockDefault, 'The matching limit for sending.');
    }
  }

  // ---- TCP --------------------------------------------------------------
  const bbr = !lan && !role('router') && since(4, 9);
  if (bbr) {
    set('tcp', 'net.core.default_qdisc', 'fq', 'fq_codel with systemd, else pfifo_fast',
      'Spaces packets out evenly, which BBR works best with. Network cards that are already up switch over after a reboot.');
    set('tcp', 'net.ipv4.tcp_congestion_control', 'bbr', 'cubic',
      'BBR measures the speed of the path instead of slowing down at every lost packet, which helps on long or lossy routes.');
  } else if (role('router')) {
    set('tcp', 'net.core.default_qdisc', 'fq_codel', 'fq_codel with systemd, else pfifo_fast',
      'Keeps queues short so one large download does not add delay for everyone behind this router.');
  }
  if (!lan && role('web', 'app', 'file', 'torrent', 'general', 'containers')) {
    set('tcp', 'net.ipv4.tcp_slow_start_after_idle', 0, 1,
      'Keeps long-lived connections at full speed after a pause instead of ramping up again.');
  }
  if (role('web') || has('quic')) {
    set('tcp', 'net.ipv4.tcp_notsent_lowat', 131072, 'unlimited',
      'Limits unsent data queued per connection, so HTTP/2 can send urgent responses first and slow clients use less memory.');
  }
  if (!lan || net('jumbo') || has('vpn')) {
    set('tcp', 'net.ipv4.tcp_mtu_probing', 1, 0,
      'Finds a working packet size when a firewall on the path hides the "packet too big" message, instead of hanging.');
  }
  if (server && role('db', 'app', 'containers', 'web')) {
    set('tcp', 'net.ipv4.tcp_keepalive_time', 300, 7200,
      'Checks idle connections after 5 minutes. Many cloud load balancers and firewalls silently drop idle connections long before the 2-hour default.');
    set('tcp', 'net.ipv4.tcp_keepalive_intvl', 30, 75, 'Retries an unanswered check every 30 seconds.');
    set('tcp', 'net.ipv4.tcp_keepalive_probes', 5, 9,
      'Gives up after 5 tries, so dead peers are cleared within about 8 minutes.');
  }
  if (busy && server) {
    set('tcp', 'net.ipv4.tcp_fin_timeout', 20, 60,
      'Frees half-closed connections whose other end has gone quiet sooner. Despite what many guides say, this does not affect TIME_WAIT.');
  }
  if (busy && role('web', 'app', 'containers')) {
    set('tcp', 'net.ipv4.ip_local_port_range', '10240 65535', '32768 60999',
      'Gives proxies and API clients about twice as many outgoing ports per destination.');
    if (k8s) {
      set('tcp', 'net.ipv4.ip_local_reserved_ports', '30000-32767', 'none',
        'Keeps outgoing connections off the Kubernetes NodePort range, which the wider port range above now overlaps.');
    }
    set('tcp', 'net.ipv4.tcp_tw_reuse', 1, since(4, 18) ? 2 : 0,
      'Lets new outgoing connections reuse recently closed ports when timestamps show it is safe.');
  }

  // ---- Queues -----------------------------------------------------------
  if (server && !role('router')) {
    const backlog = listenBacklog(s);
    const def = since(5, 4) ? 4096 : 128;
    if (backlog > def) {
      set('queues', 'net.core.somaxconn', backlog, def,
        'The longest queue of connections waiting for a service to accept them. Your service must ask for a longer queue too.');
    }
    if (busy) {
      set('queues', 'net.ipv4.tcp_max_syn_backlog', Math.max(backlog, 4096), 'scales with memory',
        'Allows more half-open connections per listening port, so bursts of new clients are not turned away.');
    }
  }
  if (conns >= 100_000 && server) {
    set('queues', 'net.ipv4.tcp_max_tw_buckets', conns >= 1_000_000 ? 2097152 : 1048576, 'scales with memory',
      'Keeps more closed connections in TIME_WAIT. When the table is full, the kernel skips this protection and logs a warning.');
  }
  if (mbps >= 10_000 || containers) {
    set('queues', 'net.core.netdev_max_backlog', mbps >= 40_000 ? 32768 : mbps >= 10_000 ? 16384 : 5000, 1000,
      containers && mbps < 10_000
        ? 'Container network interfaces queue their packets here, and the default drops packets during bursts.'
        : 'Holds more incoming packets per CPU when they arrive faster than they can be processed.');
  }
  if (mbps >= 10_000 && since(4, 12)) {
    set('queues', 'net.core.netdev_budget', 600, 300,
      'Processes more packets per round of network work, which suits fast links.');
    set('queues', 'net.core.netdev_budget_usecs', 8000, '2000–20000, by kernel build',
      'Gives each round enough time to use the larger budget.');
  }
  if (role('latency')) {
    const why = 'Programs spin for up to 50 µs waiting for a packet instead of sleeping. Lower latency, at the cost of CPU time and power.';
    set('queues', 'net.core.busy_read', 50, 0, why);
    set('queues', 'net.core.busy_poll', 50, 0, why);
  }

  // ---- Tables -----------------------------------------------------------
  if (forwards) {
    if (!k8s) {
      const want = pow2ceil(Math.max(262144, conns * 4));
      const cap = pow2floor((ram * 0.08) / 384);
      const max = Math.min(want, cap);
      const def = s.ram > 4 ? 262144 : 65536;
      if (max > def) {
        set('tables', 'net.netfilter.nf_conntrack_max', max, def,
          `Tracks more simultaneous connections for NAT and firewall rules. When this table fills up, new connections are dropped. A full table would use about ${human(max * 384)}.`,
          { module: 'nf_conntrack' });
      }
      if (role('router') || has('vpn')) {
        set('tables', 'net.netfilter.nf_conntrack_tcp_timeout_established', 86400, 432000,
          'Forgets idle tracked connections after 1 day instead of 5, so abandoned ones do not fill the table.',
          { module: 'nf_conntrack' });
      }
    }
    for (const fam of ipv6 ? ['ipv4', 'ipv6'] : ['ipv4']) {
      const why = fam === 'ipv4'
        ? 'Raises the limits on remembered neighbours (ARP). Large networks and many containers overflow the defaults, causing hard-to-trace dropouts.'
        : 'The same limits for IPv6 neighbours.';
      set('tables', `net.${fam}.neigh.default.gc_thresh1`, 1024, 128, why);
      set('tables', `net.${fam}.neigh.default.gc_thresh2`, 4096, 512, 'Soft limit, after which old entries are cleaned up.');
      set('tables', `net.${fam}.neigh.default.gc_thresh3`, 8192, 1024, 'Hard limit on entries.');
    }
  }

  // ---- Security ---------------------------------------------------------
  const strict = s.security === 'hardened';
  if (s.security !== 'none') {
    // Red Hat systems may already ship strict mode, and writing 2 would loosen it.
    const strictRp = strict && !net('multihomed') && !forwards;
    const keepsOwn = s.distro === 'rhel' && !strict && !net('multihomed') && !forwards;
    if (!k8s && !keepsOwn) {
      for (const scope of ['all', 'default']) {
        set('netsec', `net.ipv4.conf.${scope}.rp_filter`, strictRp ? 1 : 2, '0, or 2 with systemd',
          strictRp
            ? 'Drops packets that arrive on the wrong interface for their source address. The kernel uses the higher of this and the per-interface value, so interfaces already at 2 stay in loose mode.'
            : 'Drops packets whose source address is not reachable at all. Loose mode is safe with VPNs and several uplinks.');
      }
    }
    const both = (path, def, why) => {
      for (const scope of ['all', 'default']) set('netsec', path.replace('*', scope), 0, def[scope] ?? def, why);
    };
    both('net.ipv4.conf.*.accept_redirects', 1, 'Ignores ICMP messages that try to change this machine\'s routes.');
    both('net.ipv6.conf.*.accept_redirects', 1, 'The same for IPv6.');
    both('net.ipv4.conf.*.send_redirects', 1, 'Does not tell other machines to change their routes.');
    both('net.ipv4.conf.*.accept_source_route', { all: 0, default: 1 }, 'Refuses packets that dictate their own route through the network.');
    set('kernsec', 'kernel.kptr_restrict', strict ? 2 : 1, 0,
      strict ? 'Hides kernel memory addresses from everyone, including root.' : 'Hides kernel memory addresses from ordinary users.');
    set('kernsec', 'kernel.dmesg_restrict', 1, 'varies by distribution', 'Only administrators can read the kernel log.');
    set('kernsec', 'kernel.yama.ptrace_scope', strict ? 2 : 1, 'varies by distribution',
      strict
        ? 'Only administrators can attach a debugger to a process.'
        : 'Programs can only be debugged by their parent. gdb -p on your own running process needs sudo.');
    if (since(4, 4)) {
      const v = strict || !since(5, 13) ? 1 : 2;
      set('kernsec', 'kernel.unprivileged_bpf_disabled', v, since(5, 13) ? 'usually 2' : 0,
        v === 1
          ? 'Only administrators can load BPF programs, a frequent source of kernel bugs. Cannot be undone without a reboot.'
          : 'Only administrators can load BPF programs, a frequent source of kernel bugs.');
    }
    set('kernsec', 'fs.protected_hardlinks', 1, '0, or 1 with systemd', 'Stops attackers planting links in shared directories to fool privileged programs.');
    set('kernsec', 'fs.protected_symlinks', 1, '0, or 1 with systemd', 'The same protection for symbolic links.');
    if (since(4, 19)) {
      set('kernsec', 'fs.protected_fifos', strict ? 2 : 1, '0, or 1 with systemd', 'The same protection for named pipes in shared directories such as /tmp.');
      set('kernsec', 'fs.protected_regular', 2, '0, or 2 with systemd', 'The same protection for ordinary files in shared directories.');
    }
  }
  if (strict) {
    if (!ipv6) {
      set('netsec', 'net.ipv6.conf.default.accept_ra', 0, 1,
        'You do not use IPv6, so ignore any machine on the network announcing itself as an IPv6 router.');
    }
    for (const scope of ['all', 'default']) {
      set('netsec', `net.ipv4.conf.${scope}.secure_redirects`, 0, 1, 'Ignores route changes even from known gateways.');
    }
    for (const scope of ['all', 'default']) {
      set('netsec', `net.ipv4.conf.${scope}.log_martians`, 1, 0, 'Logs packets with impossible addresses. Can be noisy on shared networks.');
    }
    if (since(4, 7)) {
      set('kernsec', 'net.core.bpf_jit_harden', 2, 0,
        'Makes compiled BPF programs harder to exploit. Slows down BPF-heavy networking such as Cilium.');
    }
    set('kernsec', 'kernel.kexec_load_disabled', 1, 0,
      'Blocks replacing the running kernel. Also stops kdump from loading afterwards, and cannot be undone without a reboot.');
    set('kernsec', 'kernel.sysrq', 0, 'varies by distribution', 'Turns off the emergency keyboard commands. You lose them for recovering a frozen machine.');
    set('kernsec', 'fs.suid_dumpable', 0, '0, or 2 with systemd', 'Privileged programs never write memory dumps that could contain secrets.');
    if (s.distro === 'debian') {
      set('kernsec', 'kernel.perf_event_paranoid', 3, 'varies by version', 'Only administrators can use performance profiling.');
    }
    if (since(5, 1)) {
      set('kernsec', 'dev.tty.ldisc_autoload', 0, 1, 'Stops ordinary users loading rarely used terminal drivers, which have had security holes.');
    }
    if (since(5, 2)) {
      set('kernsec', 'vm.unprivileged_userfaultfd', 0, since(5, 11) ? 0 : 1, 'Restricts a memory feature often used in kernel exploits.');
    }
    if (since(6, 6) && !role('db', 'vmhost', 'file')) {
      set('kernsec', 'kernel.io_uring_disabled', 1, 0,
        'Limits io_uring, a fast I/O interface with a history of security holes, to administrators. Some newer databases and runtimes use it.');
    }
  }

  // ---- Reliability ------------------------------------------------------
  if (server) {
    set('reliability', 'kernel.panic', 10, 0,
      'Reboots 10 seconds after a kernel crash instead of staying frozen until someone notices.');
    if (k8s) {
      set('reliability', 'kernel.panic_on_oops', 1, 0,
        'Treats serious kernel errors as crashes, so a damaged node restarts and its pods move elsewhere. The kubelet expects this value.');
    }
  }

  let list = [...settings.values()];
  if (s.platform === 'container') list = list.filter((x) => isNamespaced(x.key));

  const order = new Map(SECTIONS.map(([id], i) => [id, i]));
  list = list
    .map((x, i) => [x, i])
    .sort(([a, i], [b, j]) => order.get(a.section) - order.get(b.section) || i - j)
    .map(([x]) => ({ ...x, doc: docUrl(x.key) }));

  return { settings: list, notes: notes(s, { since, has, runs, net, role, forwards, k8s, ipv6, strict, list, conns }), untouched: untouched(s, { has, runs, role, k8s, strict, since }) };
}

// Keys a container can set for itself because they belong to its own network
// namespace. Everything else is controlled by the host.
function isNamespaced(key) {
  if (key === 'net.core.somaxconn') return true;
  return /^net\.ipv[46]\./.test(key) && !key.includes('.neigh.default.gc_thresh');
}

function docUrl(key) {
  const base = 'https://docs.kernel.org/';
  if (key.startsWith('net.netfilter.')) return `${base}networking/nf_conntrack-sysctl.html`;
  if (/^net\.(ipv4|ipv6|bridge)\./.test(key) || key === 'net.core.somaxconn') return `${base}networking/ip-sysctl.html`;
  if (key === 'kernel.yama.ptrace_scope') return `${base}admin-guide/LSM/Yama.html`;
  if (key.startsWith('net.')) return `${base}admin-guide/sysctl/net.html`;
  if (key.startsWith('vm.')) return `${base}admin-guide/sysctl/vm.html`;
  if (key.startsWith('fs.inotify.')) return 'https://man7.org/linux/man-pages/man7/inotify.7.html';
  if (key.startsWith('fs.')) return `${base}admin-guide/sysctl/fs.html`;
  if (key.startsWith('kernel.keys.')) return `${base}security/keys/core.html`;
  if (key === 'kernel.sched_autogroup_enabled') return 'https://man7.org/linux/man-pages/man7/sched.7.html';
  if (key.startsWith('kernel.')) return `${base}admin-guide/sysctl/kernel.html`;
  return null;
}

function notes(s, c) {
  const out = [];
  const keys = new Set(c.list.map((x) => x.key));
  if (s.platform === 'container') {
    out.push(['A container cannot change most kernel settings', 'Only settings that belong to the container\'s own network are included. Apply the rest on the host, and expect some hosts to refuse even these.']);
  }
  if (keys.has('net.ipv6.conf.all.forwarding')) {
    out.push(['Check how your IPv6 uplink is configured', 'If it uses router advertisements, forwarding will make it lose its IPv6 route. Add net.ipv6.conf.<interface>.accept_ra = 2 with your uplink\'s name, such as eth0.']);
  }
  if (c.forwards) {
    out.push(['Forwarding needs a firewall', 'This machine will now pass traffic between its networks. Make sure your firewall rules say which traffic is allowed.']);
  }
  if (c.role('torrent')) {
    out.push(['Set the connection limits in your client', 'qBittorrent, Transmission and Deluge have their own limits on peers and open files, usually well below what the kernel allows. These settings make no difference until those are raised.']);
    out.push(['Your router may be the real limit', 'BitTorrent talks to thousands of addresses, which can fill the connection table on a home router and slow down everyone on the network. If that happens, lower the peer limit in your client.']);
  }
  if (c.conns >= 10_000 || c.role('torrent')) {
    out.push(['Raise the service\'s file limit too', 'Each connection and open file needs a file descriptor, and that limit is set per service. Tick “Service limits” at the top to make the file that raises it.']);
  }
  if (keys.has('net.core.somaxconn')) {
    out.push(['Raise the listen backlog in your server', 'The kernel limit is only a ceiling. Tick nginx at the top for its setting. Most other servers have an equivalent.']);
  }
  if (keys.has('net.ipv4.ip_local_port_range')) {
    out.push(['Check ports above 10240', 'A service that listens there, such as MongoDB on 27017, can find its port taken by an outgoing connection at startup. List those ports in net.ipv4.ip_local_reserved_ports.']);
  }
  if (c.has('elastic') || c.role('db') || c.runs('mysql')) {
    out.push(['Check transparent huge pages', 'Many databases ask for them to be set to madvise or never. That is controlled in /sys, not by sysctl, so follow your database\'s documentation.']);
  }
  if (c.k8s) {
    out.push(['Your network plugin may override some of this', 'Calico, Cilium and others manage reverse-path filtering, and kube-proxy sets the connection tracking limits, so those are left out here.']);
  }
  if (s.distro === 'rhel') {
    out.push(['Check whether tuned is active', 'RHEL and Fedora often run the tuned service, which sets some of the same values. Run tuned-adm active to see its profile.']);
  }
  if (!c.since(4, 9)) {
    out.push(['This kernel is very old', 'Better congestion control and many limits arrived in later versions. Upgrading the kernel will help more than tuning this one.']);
  }
  return out.map(([title, body]) => ({ title, body }));
}

function untouched(s, c) {
  const out = [
    ['net.ipv4.tcp_timestamps, tcp_sack, tcp_window_scaling', 'Old guides turn these off to save CPU. They are on by default, and fast connections depend on them.'],
    ['net.ipv4.tcp_mem', 'Counted in pages, not bytes, and often copied wrongly. The kernel sizes it from your memory at boot.'],
    ['vm.drop_caches', 'Clearing the cache makes the system slower. Memory used as cache is already available to programs.'],
    ['net.ipv6.conf.all.disable_ipv6', 'Turning IPv6 off this way breaks software that expects it to exist, and gains no speed.'],
    ['net.ipv4.icmp_echo_ignore_all', 'Blocking ping hides very little and makes network problems harder to diagnose.'],
  ];
  if (!c.since(4, 12)) out.push(['net.ipv4.tcp_tw_recycle', 'Breaks connections for clients behind NAT. It was removed in Linux 4.12.']);
  else out.push(['net.ipv4.tcp_tw_recycle', 'Still found in many guides. It broke clients behind NAT and no longer exists since Linux 4.12.']);
  if (c.since(5, 13)) out.push(['kernel.sched_* latency settings', 'Most scheduler settings moved out of sysctl in Linux 5.13, so old values only cause errors.']);
  if (s.distro !== 'alpine') out.push(['fs.file-max', 'systemd already sets it to the maximum. The limit you actually reach is the one set per service.']);
  if (c.role('web')) out.push(['net.ipv4.tcp_fastopen', 'Some firewalls and middleboxes mishandle it, and most browsers have dropped support.']);
  if (c.runs('postgres')) out.push(['vm.overcommit_memory = 2', 'PostgreSQL\'s manual suggests it for dedicated servers, but with the wrong ratio it makes programs fail with memory still free. Test it before using it.']);
  if (c.strict) out.push(['user.max_user_namespaces', 'Setting it to 0 closes off some attacks but breaks browser sandboxes, Flatpak and rootless containers.']);
  return out.map(([key, why]) => ({ key, why }));
}

// ---- Output ---------------------------------------------------------------

function wrap(text, width = 62) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + word.length + 1 > width) { lines.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

// Two programs can share a setting name, so switches use a name with a prefix.
export const settingId = (x) => (x.program ? `${x.program}:${x.key}` : x.key);

// Settings the user switched off are dropped; optional ones start switched off.
export function isEnabled(setting, overrides = {}) {
  return overrides[settingId(setting)] ?? !setting.optional;
}

export function activeSettings(result, overrides) {
  return result.settings.filter((x) => isEnabled(x, overrides));
}

export function modulesFor(active) {
  return [...new Set(active.map((x) => x.module).filter(Boolean))];
}

// How a file is written. Programs override what differs from sysctl.
const SYSCTL_FORMAT = {
  path: FILE_PATH,
  comment: '#',
  sections: SECTIONS,
  header: '',
  line: () => ['', ' = ', ''],
};

// Returns an array of { type, text, key?, value?, parts? } so the page can style
// lines without re-parsing them.
export function renderLines(result, { overrides = {}, comments = true, summary = '' } = {}) {
  const f = { ...SYSCTL_FORMAT, ...result.format };
  const active = activeSettings(result, overrides);
  const lines = [];
  let indent = '';
  const comment = (text) => lines.push({ type: 'comment', text: `${indent}${f.comment} ${text}` });
  const blank = () => lines.push({ type: 'blank', text: '' });

  comment(f.path);
  comment('Generated by https://sysctl.online');
  if (summary) wrap(summary).forEach(comment);
  if (f.header) { blank(); lines.push({ type: 'heading', text: f.header }); }

  for (const [id, title, block] of f.sections) {
    const group = active.filter((x) => x.section === id);
    if (!group.length) continue;
    blank();
    lines.push({ type: 'heading', text: `${f.comment} --- ${title} ---` });
    if (block) { lines.push({ type: 'heading', text: `${block} {` }); indent = '    '; }
    let lastWhy = null;
    for (const x of group) {
      if (comments && x.why !== lastWhy) {
        blank();
        wrap(x.why).forEach(comment);
      }
      lastWhy = x.why;
      const [before, middle, after] = f.line(x);
      lines.push({ type: 'setting', text: `${indent}${before}${x.key}${middle}${x.value}${after}`, parts: [indent + before, middle, after], key: x.key, value: x.value });
    }
    if (block) { indent = ''; lines.push({ type: 'heading', text: '}' }); }
  }
  return lines;
}

export function renderText(result, opts) {
  return `${renderLines(result, opts).map((l) => l.text).join('\n')}\n`;
}
