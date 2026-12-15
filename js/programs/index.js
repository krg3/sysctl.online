// Every file the site can make, sysctl first.

import * as sysctl from '../engine.js';
import { steps as sysctlSteps } from '../install.js';
import { memoryPlan } from '../memory.js';
import { generate as postgres } from './postgres.js';
import { generate as mysql } from './mysql.js';
import { generate as redis } from './redis.js';
import { generate as nginx } from './nginx.js';
import { generate as php } from './php.js';
import { generate as zfs } from './zfs.js';
import { generate as service } from './service.js';

const PROGRAMS = {
  postgres: ['PostgreSQL', postgres],
  mysql: ['MySQL', mysql],
  redis: ['Redis', redis],
  nginx: ['nginx', nginx],
  php: ['PHP-FPM', php],
  zfs: ['ZFS', zfs],
  service: ['Service limits', service],
};

const tabName = (id, s) => {
  if (id === 'mysql' && s.myFlavor === 'mariadb') return 'MariaDB';
  if (id === 'redis' && s.rdFlavor === 'valkey') return 'Valkey';
  return PROGRAMS[id][0];
};

// `s` must already have been through effective().
export function generateAll(s) {
  const plan = memoryPlan(s);
  const base = sysctl.generate(s);
  const files = [{
    id: 'sysctl', name: 'sysctl', ...base,
    fileName: sysctl.FILE_NAME, cmdPath: sysctl.FILE_PATH,
    stepsFor: (active) => sysctlSteps(s, sysctl.modulesFor(active)),
  }];
  for (const id of s.programs) {
    const made = PROGRAMS[id][1](s, plan);
    files.push({ id, name: tabName(id, s), ...made, stepsFor: () => made.steps });
  }
  return { files, plan };
}
