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
          ['torrent', 'BitTorrent server', 'qBittorrent, Transmission, Deluge'],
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
          ['elastic', 'Elasticsearch or OpenSearch'],
          ['vpn', 'VPN gateway (routes for clients)'],
          ['quic', 'HTTP/3 or other QUIC traffic'],
        ],
      },
      {
        id: 'programs', type: 'checks', label: 'Also make config files for', def: [],
        options: [
          ['postgres', 'PostgreSQL'],
          ['mysql', 'MySQL or MariaDB'],
          ['redis', 'Redis or Valkey'],
          ['nginx', 'nginx'],
          ['php', 'PHP-FPM'],
          ['zfs', 'ZFS'],
          ['service', 'Service limits (systemd)'],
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
        id: 'cores', type: 'number', label: 'CPU cores', unit: 'cores', def: 4, min: 1, max: 1024, whole: true,
        help: 'The output of nproc.',
        showIf: (s) => ['postgres', 'mysql', 'redis', 'nginx', 'php'].some((p) => s.programs.includes(p)),
      },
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
  program('postgres', 'PostgreSQL', [
    {
      id: 'pgVersion', type: 'radio', label: 'PostgreSQL version', def: '18', compact: true,
      options: [['19', '19'], ['18', '18'], ['17', '17'], ['16', '16'], ['15', '15']],
    },
    {
      id: 'pgWork', type: 'radio', label: 'What the queries are like', def: 'web',
      options: [
        ['web', 'Website or app', 'Many small, quick queries'],
        ['oltp', 'Busy transactions', 'Constant inserts and updates'],
        ['dw', 'Reports and analytics', 'A few large, slow queries'],
        ['mixed', 'A mix', 'Both at once, or not sure'],
      ],
    },
    { id: 'pgConns', type: 'number', label: 'Most connections at once', unit: 'connections', def: 100, min: 5, max: 10000, whole: true, help: 'If you use a pooler such as PgBouncer, count its connections to PostgreSQL.' },
    {
      id: 'pgHuge', type: 'radio', label: 'Huge pages', def: 'off',
      options: [
        ['off', 'Leave as is', 'Right for most servers'],
        ['on', 'Reserve them', 'Helps large databases. Sets aside memory in the kernel file too'],
      ],
    },
    memoryQuestion('pgMem', 'PostgreSQL'),
  ]),
  program('mysql', 'MySQL or MariaDB', [
    {
      id: 'myFlavor', type: 'radio', label: 'Which one', def: 'mariadb', compact: true,
      options: [['mysql84', 'MySQL 8.4 or 9'], ['mysql80', 'MySQL 8.0'], ['mariadb', 'MariaDB 10.11 or newer']],
    },
    {
      id: 'myWrites', type: 'radio', label: 'How much it writes', def: 'mixed', compact: true,
      options: [['read', 'Mostly reads'], ['mixed', 'A mix'], ['heavy', 'Mostly writes']],
    },
    { id: 'myConns', type: 'number', label: 'Most connections at once', unit: 'connections', def: 151, min: 10, max: 20000, whole: true, help: '' },
    {
      id: 'mySafe', type: 'radio', label: 'If the power fails', def: 'full',
      options: [
        ['full', 'Lose nothing', 'Every saved change is on disk'],
        ['relaxed', 'Losing a second is fine', 'Much faster writes on slow disks'],
      ],
    },
    memoryQuestion('myMem', 'the database'),
  ]),
  program('redis', 'Redis or Valkey', [
    {
      id: 'rdFlavor', type: 'radio', label: 'Which one', def: 'redis', compact: true,
      options: [['redis', 'Redis'], ['valkey', 'Valkey']],
    },
    {
      id: 'rdUse', type: 'radio', label: 'What it holds', def: 'cache',
      options: [
        ['cache', 'Cache', 'Old entries can be thrown away'],
        ['store', 'Data, sessions or queues', 'Nothing may be thrown away'],
      ],
    },
    {
      id: 'rdSave', type: 'radio', label: 'Saving to disk', def: 'rdb',
      options: [
        ['none', 'Never', 'Starts empty after a restart'],
        ['rdb', 'Snapshots', 'Can lose the last few minutes'],
        ['aof', 'Log every change', 'Loses about a second at most'],
      ],
    },
    memoryQuestion('rdMem', 'it'),
  ]),
  program('nginx', 'nginx', [
    {
      id: 'ngServe', type: 'radio', label: 'What it serves', def: 'both', compact: true,
      options: [['static', 'Files'], ['proxy', 'Passes requests to apps'], ['both', 'Both']],
    },
    {
      id: 'ngOpts', type: 'checks', label: 'Features', def: ['tls', 'gzip'],
      options: [['tls', 'HTTPS'], ['gzip', 'Compress text']],
    },
    { id: 'ngUpload', type: 'number', label: 'Largest upload to allow', unit: 'MB', def: 1, min: 1, max: 102400, whole: true, help: 'nginx refuses anything over 1 MB unless told otherwise.' },
  ]),
  program('php', 'PHP-FPM', [
    {
      id: 'phpVersion', type: 'radio', label: 'PHP version', def: '8.4', compact: true,
      options: [['8.6', '8.6'], ['8.5', '8.5'], ['8.4', '8.4'], ['8.3', '8.3'], ['8.2', '8.2']],
    },
    {
      id: 'phpTraffic', type: 'radio', label: 'Traffic', def: 'varies',
      options: [
        ['steady', 'Busy all day', 'Keeps every process ready'],
        ['varies', 'Goes up and down', 'Adds processes when needed'],
        ['quiet', 'Mostly quiet', 'Uses no memory when idle'],
      ],
    },
    { id: 'phpProc', type: 'number', label: 'Memory per PHP process', unit: 'MB', def: 64, min: 8, max: 4096, whole: true, help: 'Check a running server with: ps -o rss,cmd -C php-fpm8.4 (use your version). The figure is in KB. Plugin-heavy sites often need 100 MB or more.' },
    memoryQuestion('phpMem', 'PHP'),
  ]),
  program('zfs', 'ZFS', [
    {
      id: 'zfsVersion', type: 'radio', label: 'OpenZFS version', def: 'new', compact: true,
      help: 'The output of zfs version.',
      options: [['new', '2.3 or newer'], ['old', '2.2 or older']],
    },
    {
      id: 'zfsRoot', type: 'radio', label: 'Does the system boot from ZFS?', def: 'no', compact: true,
      options: [['no', 'No'], ['yes', 'Yes']],
    },
    memoryQuestion('zfsMem', 'the ZFS cache'),
  ]),
  program('service', 'Service limits', [
    { id: 'svName', type: 'text', label: 'Service name', def: 'myapp', pattern: /^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,63}$/, help: 'As systemctl shows it, such as qbittorrent-nox. Change the name to make a file for another service.', problem: 'Use letters, numbers and - _ . : @ only.' },
    {
      id: 'svFiles', type: 'radio', label: 'Open files and connections', def: '65536', compact: true,
      options: [['65536', 'Up to 65,536'], ['1048576', 'Up to 1 million']],
    },
    {
      id: 'svOpts', type: 'checks', label: 'Behaviour', def: ['restart'],
      options: [['restart', 'Restart if it crashes'], ['tasks', 'Runs thousands of threads or processes']],
    },
    {
      id: 'svOom', type: 'radio', label: 'If the machine runs out of memory', def: 'normal', compact: true,
      options: [['normal', 'Treat it like the rest'], ['protect', 'Stop it last'], ['first', 'Stop it first']],
    },
    { id: 'svMem', type: 'number', label: 'Memory limit', unit: 'GB', def: null, optional: true, min: 0.05, max: 24576, help: 'Leave blank for no limit.' },
  ]),
];

function program(id, title, questions) {
  return { id, title, questions, showIf: (s) => s.programs.includes(id) };
}

function memoryQuestion(id, name) {
  return { id, type: 'number', label: `Memory for ${name}`, unit: 'GB', def: null, optional: true, min: 0.05, max: 24576, help: 'Leave blank to split memory automatically.' };
}

// A question is hidden when its own rule or its group's rule says so.
for (const g of GROUPS) {
  for (const q of g.questions) {
    const own = q.showIf;
    if (g.showIf) q.showIf = own ? (s) => g.showIf(s) && own(s) : g.showIf;
  }
}

export const QUESTIONS = GROUPS.flatMap((g) => g.questions);

// Answers as the generators should see them: a hidden question falls back to
// its default so it cannot keep influencing a file.
export function effective(answers) {
  const out = { ...answers };
  for (const q of QUESTIONS) if (q.showIf && !q.showIf(answers)) out[q.id] = q.def;
  return out;
}

// Returns the parsed value, or undefined if the text is not acceptable.
export function parseField(q, text) {
  const t = String(text ?? '').trim();
  if (q.type === 'kernel') return parseKernel(t)?.join('.');
  if (q.type === 'text') {
    const name = t.replace(/\.service$/, '');
    return q.pattern.test(name) ? name : undefined;
  }
  if (t === '') return q.optional ? null : undefined;
  const n = Number(t.replace(',', '.'));
  return Number.isFinite(n) && n >= q.min && n <= q.max && (!q.whole || Number.isInteger(n)) ? n : undefined;
}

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
    } else {
      const parsed = parseField(q, v);
      if (parsed !== undefined) out[q.id] = parsed;
    }
  }
  // Links made before programs had their own question listed these as extras.
  const old = String(raw.extras ?? '').split(',');
  for (const id of ['postgres', 'redis']) if (old.includes(id) && !out.programs.includes(id)) out.programs.push(id);
  return out;
}
