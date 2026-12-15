// "Fill this in for me": a read-only command the user runs on the target
// machine, and a parser for what it prints. The text stays in the browser.

import { parseKernel } from './questions.js';

export const DETECT_COMMAND = [
  '(',
  '. /etc/os-release; echo "distro=$ID $ID_LIKE"',
  'echo "kernel=$(uname -r)"',
  'echo "cpus=$(nproc)"',
  'echo "virt=$(systemd-detect-virt 2>/dev/null)"',
  `awk '/^MemTotal/{print "mem_kb=" $2}' /proc/meminfo`,
  `awk 'NR>1{print "swap=" $1}' /proc/swaps`,
  'echo "nodes=$(ls -d /sys/devices/system/node/node[0-9]* 2>/dev/null | wc -l)"',
  'for d in /sys/block/*; do [ -e "$d/device" ] && echo "disk=${d##*/} $(cat "$d/queue/rotational")"; done',
  'for n in /sys/class/net/*; do [ -e "$n/device" ] && echo "nic=$(cat "$n/speed" 2>/dev/null)"; done',
  'grep -qvE "^fe80| lo$" /proc/net/if_inet6 2>/dev/null && echo "ipv6=yes"',
  'echo "end=1"',
  ')',
].join('\n');

const CONTAINER_VIRT = ['lxc', 'lxc-libvirt', 'openvz', 'docker', 'podman', 'systemd-nspawn', 'container-other'];

// Returns { answers, found } where found lists readable labels.
export function parseDetection(text) {
  const all = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(distro|kernel|cpus|virt|mem_kb|swap|nodes|disk|nic|ipv6)=(.*)$/.exec(line);
    if (m) (all[m[1]] ??= []).push(m[2].trim());
  }
  const one = (k) => all[k]?.[0] ?? '';
  const answers = {};
  const found = [];

  const ids = one('distro').toLowerCase().split(/\s+/).filter(Boolean);
  const families = [
    ['debian', ['debian', 'ubuntu']], ['rhel', ['rhel', 'fedora', 'centos']], ['arch', ['arch']],
    ['suse', ['suse', 'opensuse', 'sles']], ['alpine', ['alpine']],
  ];
  if (ids.length) {
    answers.distro = families.find(([, names]) => names.some((n) => ids.includes(n)))?.[0] ?? 'other';
    found.push('distribution');
  }

  const k = parseKernel(one('kernel'));
  if (k) { answers.kernel = k.join('.'); found.push('kernel'); }

  const cpus = Number(one('cpus'));
  if (cpus > 0) { answers.cores = cpus; found.push('CPU cores'); }

  const virt = one('virt');
  if (virt) {
    answers.platform = virt === 'none' ? 'metal' : CONTAINER_VIRT.includes(virt) ? 'container' : 'vm';
    found.push('platform');
  }

  const kb = Number(one('mem_kb'));
  if (kb > 0) {
    // MemTotal is a little under the installed size; round to what was bought.
    const gb = kb / 1024 / 1024;
    answers.ram = gb < 1 ? Math.max(0.25, Math.ceil(gb * 4) / 4) : Math.ceil(gb);
    found.push('memory');
  }

  // /proc/swaps is always readable, so no entries means no swap, provided
  // the command clearly ran.
  if (all.swap) { answers.swap = all.swap.some((d) => d.includes('zram')) ? 'zram' : 'disk'; found.push('swap'); }
  else if (kb > 0) { answers.swap = 'none'; found.push('swap'); }

  const nodes = Number(one('nodes'));
  if (nodes > 0) answers.numa = nodes > 1 ? '2' : '1';

  // Virtual disks often claim to be spinning when they are not, so only
  // believe names that identify real hardware.
  const disks = (all.disk ?? []).map((d) => d.split(/\s+/));
  const named = (re) => disks.filter(([n]) => re.test(n));
  const sata = named(/^sd/);
  if (named(/^nvme/).length) answers.storage = 'nvme';
  else if (sata.length && answers.platform === 'metal') answers.storage = sata.some(([, r]) => r === '0') ? 'ssd' : 'hdd';
  else if (!sata.length && named(/^mmcblk/).length) answers.storage = 'sd';
  if (answers.storage) found.push('storage');

  const speed = Math.max(0, ...(all.nic ?? []).map(Number).filter(Number.isFinite));
  if (speed > 0) {
    answers.speed = speed >= 100000 ? '100000' : speed >= 20000 ? '40000' : speed >= 10000 ? '10000' : speed >= 2500 ? '2500' : speed >= 1000 ? '1000' : '100';
    found.push('link speed');
  }
  if (kb > 0) answers.ipv6 = one('ipv6') === 'yes';

  return { answers, found };
}
