// Step-by-step instructions, adjusted to the distribution and the config.

import { FILE_NAME, FILE_PATH } from './engine.js';

export function heredoc(text, su = 'sudo', path = FILE_PATH) {
  return `${su} tee ${path} >/dev/null <<'SYSCTL_ONLINE'\n${text}SYSCTL_ONLINE`;
}

export function steps(state, modules) {
  const alpine = state.distro === 'alpine';
  const su = alpine ? 'doas' : 'sudo';
  const list = [
    {
      title: 'Save your current settings',
      body: 'This gives you something to compare against later. Only you can read the copy, because it can include private values.',
      code: `(umask 077; ${su} sysctl -a > ~/sysctl-before.txt 2>/dev/null)`,
    },
    {
      title: 'Put the file in place',
      body: 'If you downloaded the file on the machine itself, move it into /etc/sysctl.d. Over SSH, use the “Copy as command” button above and paste the result into your terminal instead.',
      code: `${su} install -m 644 ~/Downloads/${FILE_NAME} ${FILE_PATH}`,
    },
  ];
  if (modules.length) {
    list.push({
      title: modules.length > 1 ? 'Load the kernel modules it needs' : 'Load the kernel module it needs',
      body: 'Some of these settings only exist while a module is loaded. This loads it now and at every boot.',
      code: `printf '%s\\n' ${modules.join(' ')} | ${su} tee /etc/modules-load.d/sysctl-online.conf\n${su} modprobe -a ${modules.join(' ')}`,
    });
  }
  list.push(
    {
      title: 'Apply it',
      body: alpine
        ? 'The file is also applied at every boot. An error about an unknown key means your kernel does not have that setting. You can delete that line.'
        : 'The file is also applied at every boot. An error about an unknown key means your kernel does not have that setting, and the rest still apply. Entries in /etc/sysctl.conf can override this file, so check there if a value does not stick.',
      code: alpine ? `${su} sysctl -p ${FILE_PATH}\n${su} rc-update add sysctl boot` : `${su} sysctl --system`,
    },
    {
      title: 'Check that it worked',
      body: 'Compares every line in the file with the running kernel. No output means everything matches.',
      code: [
        `grep '^[a-z]' ${FILE_PATH} | while IFS='=' read -r key want; do`,
        '  key=$(echo $key); want=$(echo $want)',
        `  got=$(echo $(${su} sysctl -n "$key" 2>/dev/null))`,
        '  [ "$got" = "$want" ] || echo "$key: wanted $want, got ${got:-nothing}"',
        'done',
      ].join('\n'),
    },
    {
      title: 'To undo it',
      body: 'Remove the file and reboot. Deleting it alone does not change the running values back.',
      code: `${su} rm -f ${FILE_PATH}${modules.length ? ' /etc/modules-load.d/sysctl-online.conf' : ''}\n${su} reboot`,
    },
  );
  return list;
}
