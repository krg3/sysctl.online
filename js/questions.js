// The questionnaire. Every question here changes the output of engine.js;
// if a question stops affecting the config, delete it.

const SERVER_NUMA_ROLES = ['db', 'vmhost', 'latency'];

export const GROUPS = [
  {
    id: 'use',
    title: 'What it does',
    questions: [
      {
        id: 'role', type: 'radio', label: 'Main job', def: 'general',
        options: [
          ['general', 'General server', 'A bit of everything, or not sure'],
          ['web', 'Web server or proxy', 'nginx, Caddy, HAProxy, CDN edge'],
          ['app', 'Application server', 'APIs, workers, lots of outbound calls'],
          ['db', 'Database', 'PostgreSQL, MySQL, MongoDB'],
          ['file', 'File server or NAS', 'NFS, SMB, backups, bulk transfer'],
          ['containers', 'Container host', 'Docker, Podman, Kubernetes node'],
          ['vmhost', 'VM host', 'KVM, Proxmox, libvirt'],
          ['router', 'Router or firewall', 'Forwards traffic for other machines'],
          ['desktop', 'Desktop or laptop', 'Everyday use and development'],
          ['gaming', 'Gaming PC', 'Steam, Proton, Wine'],
          ['latency', 'Low-latency system', 'Trading, audio, real-time work'],
        ],
      },
      {
        id: 'extras', type: 'checks', label: 'Also running', def: [],
        options: [
          ['docker', 'Docker or Podman'],
          ['k8s', 'Kubernetes'],
          ['postgres', 'PostgreSQL'],
          ['redis', 'Redis or Valkey'],
          ['elastic', 'Elasticsearch or OpenSearch'],
          ['vpn', 'VPN gateway (routes for clients)'],
          ['quic', 'HTTP/3 or other QUIC traffic'],
        ],
      },
    ],
  },
  {
    id: 'hw',
    title: 'Hardware and OS',
    questions: [
      {
        id: 'distro', type: 'radio', label: 'Distribution', def: 'debian', compact: true,
        options: [
          ['debian', 'Debian / Ubuntu'], ['rhel', 'RHEL / Fedora'], ['arch', 'Arch'],
          ['suse', 'SUSE'], ['alpine', 'Alpine'], ['other', 'Other'],
        ],
      },
      { id: 'kernel', type: 'kernel', label: 'Kernel version', def: '6.8', help: 'The output of uname -r. The first two numbers are enough.' },
      {
        id: 'platform', type: 'radio', label: 'Runs on', def: 'vm', compact: true,
        options: [['metal', 'Physical hardware'], ['vm', 'Virtual machine or VPS'], ['container', 'LXC or OpenVZ container']],
      },
      { id: 'ram', type: 'number', label: 'Memory', unit: 'GB', def: 8, min: 0.25, max: 24576, step: 'any' },
      {
        id: 'storage', type: 'radio', label: 'Main storage', def: 'ssd', compact: true,
        options: [['nvme', 'NVMe'], ['ssd', 'SATA SSD or cloud disk'], ['hdd', 'Hard disk'], ['sd', 'SD card or eMMC'], ['net', 'Network storage']],
      },
      {
        id: 'swap', type: 'radio', label: 'Swap', def: 'disk', compact: true,
        options: [['none', 'None'], ['disk', 'File or partition'], ['zram', 'zram']],
      },
      {
        id: 'numa', type: 'radio', label: 'CPU sockets', def: '1', compact: true,
        options: [['1', 'One'], ['2', 'Two or more']],
        showIf: (s) => SERVER_NUMA_ROLES.includes(s.role) && s.platform === 'metal',
      },
    ],
  },
  {
    id: 'net',
    title: 'Network',
    questions: [
      {
        id: 'speed', type: 'radio', label: 'Link speed', def: '1000', compact: true,
        options: [['100', '100 Mbps or less'], ['1000', '1 Gbps'], ['2500', '2.5–5 Gbps'], ['10000', '10 Gbps'], ['40000', '25–40 Gbps'], ['100000', '100 Gbps+']],
      },
      {
        id: 'distance', type: 'radio', label: 'Where most traffic goes', def: 'world',
        options: [
          ['lan', 'Same network', 'About 1 ms away'],
          ['region', 'Same region', 'About 30 ms away'],
          ['world', 'Anywhere in the world', 'Up to about 150 ms away'],
          ['sat', 'Satellite or very long links', 'Around 600 ms away'],
        ],
      },
      {
        id: 'conns', type: 'radio', label: 'Connections open at peak', def: 's', compact: true,
        options: [['s', 'Under 1,000'], ['m', '1,000–10,000'], ['l', '10,000–100,000'], ['xl', 'Over 100,000']],
      },
      {
        id: 'netopts', type: 'checks', label: 'Network details', def: ['ipv6'],
        options: [['ipv6', 'Uses IPv6'], ['multihomed', 'More than one uplink or asymmetric routes'], ['jumbo', 'Jumbo frames or tunnels']],
      },
    ],
  },
  {
    id: 'prefs',
    title: 'Security',
    questions: [
      {
        id: 'security', type: 'radio', label: 'Kernel hardening', def: 'standard',
        options: [
          ['none', 'Leave as is', 'Performance settings only'],
          ['standard', 'Standard', 'Safe on nearly any system'],
          ['hardened', 'Strict', 'Can break debuggers, profilers and kdump'],
        ],
      },
    ],
  },
];

export const QUESTIONS = GROUPS.flatMap((g) => g.questions);

export function defaults() {
  return Object.fromEntries(QUESTIONS.map((q) => [q.id, Array.isArray(q.def) ? [...q.def] : q.def]));
}

export function parseKernel(text) {
  const m = /(\d{1,2})\.(\d{1,3})/.exec(String(text ?? ''));
  return m ? [Number(m[1]), Number(m[2])] : null;
}

// Coerce anything (URL hash, pasted text) into a valid state. Nothing that
// fails validation ever reaches the generated file.
export function sanitize(raw = {}) {
  const out = defaults();
  for (const q of QUESTIONS) {
    const v = raw[q.id];
    if (v === undefined || v === null) continue;
    if (q.type === 'radio') {
      if (q.options.some(([id]) => id === String(v))) out[q.id] = String(v);
    } else if (q.type === 'checks') {
      const list = Array.isArray(v) ? v : String(v).split(',');
      out[q.id] = q.options.map(([id]) => id).filter((id) => list.includes(id));
    } else if (q.type === 'number') {
      const n = Number(v);
      if (Number.isFinite(n) && n >= q.min && n <= q.max) out[q.id] = n;
    } else if (q.type === 'kernel') {
      const k = parseKernel(v);
      if (k) out[q.id] = k.join('.');
    }
  }
  return out;
}
