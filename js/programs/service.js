import { FILE, collector, install, su } from './common.js';

const MAN = 'https://www.freedesktop.org/software/systemd/man/latest/systemd.';

export function generate(s) {
  const { settings, set } = collector('service');
  const name = s.svName;
  const opt = (x) => s.svOpts.includes(x);

  set('limits', 'LimitNOFILE', s.svFiles, '1024, up to 524288 if the program asks', 'How many files and connections it can have open. Running out shows up as “too many open files”.', { doc: `${MAN}exec.html` });
  if (opt('tasks')) {
    set('limits', 'TasksMax', 'infinity', '15% of the system limit', 'Removes the limit on threads and processes. Going over it shows up as “resource temporarily unavailable”.', { doc: `${MAN}resource-control.html` });
  }
  if (s.svMem !== null) {
    set('limits', 'MemoryMax', `${Math.round(s.svMem * 1024)}M`, 'no limit', 'If it uses more than this, the system stops it instead of letting it take down the machine.', { doc: `${MAN}resource-control.html` });
  }
  if (opt('restart')) {
    set('recovery', 'Restart', 'on-failure', 'no', 'Starts it again if it crashes, but not when you stop it yourself.', { doc: `${MAN}service.html` });
    set('recovery', 'RestartSec', 5, '0.1 seconds', 'Waits 5 seconds before each restart, so a service that keeps failing does not use up the CPU.', { doc: `${MAN}service.html` });
  }
  if (s.svOom !== 'normal') {
    set('recovery', 'OOMScoreAdjust', s.svOom === 'protect' ? -500 : 500, 0,
      s.svOom === 'protect' ? 'If memory runs out, the system stops other programs before this one.' : 'If memory runs out, the system stops this before anything more important.', { doc: `${MAN}exec.html` });
  }

  const fileName = `90-${FILE}.conf`;
  const dir = `/etc/systemd/system/${name}.service.d`;
  const path = `${dir}/${fileName}`;
  const notes = [];
  if (s.distro === 'alpine') notes.push({ title: 'Alpine does not use systemd', body: 'This file only works with systemd. On Alpine, put rc_ulimit="-n 65536" in /etc/conf.d/ for the service instead.' });
  if (name === 'myapp') notes.push({ title: 'Enter your service\'s name', body: 'The file is for a made-up service called myapp. Run systemctl list-units --type=service to find the real name.' });
  notes.push({ title: 'The program may have its own limit', body: 'Many programs also have a setting for open files or connections. The lower of the two applies.' });

  return {
    settings,
    notes,
    untouched: [
      { key: '/etc/security/limits.conf', why: 'Most guides point here, but it only affects people who log in. Services ignore it.' },
      { key: 'LimitNOFILE=infinity', why: 'Some programs prepare for every possible file at startup, so a huge limit makes them slow or memory-hungry.' },
    ],
    steps: [
      { title: 'Make a folder for the file', body: 'This adds to the service\'s own settings without changing them.', code: `${su(s)} mkdir -p ${dir}` },
      install(s, fileName, path),
      { title: 'Apply it', body: 'This restarts the service.', code: `${su(s)} systemctl daemon-reload\n${su(s)} systemctl restart ${name}` },
      { title: 'Check that it worked', body: 'Shows the values in use.', code: `systemctl show ${name} -p ${settings.map((x) => (x.key === 'RestartSec' ? 'RestartUSec' : x.key)).join(' -p ')}` },
      { title: 'To undo it', body: 'Remove the file and restart.', code: `${su(s)} rm -f ${path}\n${su(s)} systemctl daemon-reload\n${su(s)} systemctl restart ${name}` },
    ],
    fileName,
    cmdPath: path,
    cmdBefore: `${su(s)} mkdir -p ${dir}\n`,
    format: {
      path,
      header: '[Service]',
      sections: [['limits', 'Limits'], ['recovery', 'When things go wrong']],
      line: () => ['', '=', ''],
    },
  };
}
