// Splits the machine's memory between the programs being configured, so that
// several files made together never promise the same memory twice.

const NAMES = { postgres: 'PostgreSQL', mysql: 'MySQL or MariaDB', redis: 'Redis or Valkey', php: 'PHP-FPM', zfs: 'ZFS cache' };
const ANSWER = { postgres: 'pgMem', mysql: 'myMem', redis: 'rdMem', php: 'phpMem', zfs: 'zfsMem' };
const WEIGHT = { postgres: 4, mysql: 4, redis: 2, php: 3, zfs: 2 };

// What the machine's main job needs beyond the programs listed above.
const OTHER = { general: 1, web: 0.5, app: 4, db: 0.5, file: 1, torrent: 1, containers: 5, vmhost: 8, router: 1, desktop: 6, gaming: 8, latency: 4 };

// All amounts are in MiB.
export function memoryPlan(s) {
  const total = Math.floor(s.ram * 1024);
  const system = Math.floor(Math.min(4096, Math.max(total * 0.1, Math.min(512, total * 0.25))));
  const ids = Object.keys(NAMES).filter((id) => s.programs.includes(id));

  const weight = (id) => {
    if (id !== 'zfs') return WEIGHT[id];
    return s.role === 'file' ? 8 : s.role === 'vmhost' ? 1 : WEIGHT.zfs;
  };
  const other = OTHER[s.role]
    + (s.extras.includes('elastic') ? 4 : 0)
    + (s.role !== 'containers' && (s.extras.includes('docker') || s.extras.includes('k8s')) ? 2 : 0);

  const fixed = ids.filter((id) => s[ANSWER[id]] !== null);
  const auto = ids.filter((id) => s[ANSWER[id]] === null);
  const fixedTotal = fixed.reduce((sum, id) => sum + Math.round(s[ANSWER[id]] * 1024), 0);
  const left = Math.max(0, total - system - fixedTotal);
  const weights = auto.reduce((sum, id) => sum + weight(id), other);

  const items = ids.map((id) => {
    const manual = s[ANSWER[id]] !== null;
    // ZFS ignores a limit that is not above 1/32 of RAM or 64 MiB.
    const floor = id === 'zfs' ? Math.ceil(Math.max(64, total / 32)) + 1 : 64;
    const mb = manual ? Math.round(s[ANSWER[id]] * 1024) : Math.floor((left * weight(id)) / weights);
    return { id, answer: ANSWER[id], name: NAMES[id], manual, mb: Math.max(mb, floor) };
  });
  const used = items.reduce((sum, x) => sum + x.mb, 0);
  return { total, system, items, rest: Math.max(0, total - system - used), over: system + used > total };
}

export const share = (plan, id) => plan.items.find((x) => x.id === id).mb;

export function formatMb(mb) {
  return mb >= 1024 ? `${+(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
}
