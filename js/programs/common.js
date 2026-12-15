// Collects settings for one program's file.

export const FILE = 'sysctl-online';

export function collector(program) {
  const settings = [];
  return {
    settings,
    set: (section, key, value, def, why, opts = {}) =>
      settings.push({ program, section, key, value: String(value), def: String(def), why, ...opts }),
  };
}

export const pow2ceil = (n) => 2 ** Math.ceil(Math.log2(n));
export const pow2floor = (n) => 2 ** Math.floor(Math.log2(n));
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
export const su = (s) => (s.distro === 'alpine' ? 'doas' : 'sudo');

// Restart or reload commands differ only on Alpine.
export function service(s, action, name) {
  return s.distro === 'alpine' ? `${su(s)} rc-service ${name} ${action}` : `${su(s)} systemctl ${action} ${name}`;
}

export const install = (s, fileName, path) => ({
  title: 'Put the file in place',
  body: 'If you downloaded the file on the machine itself, run this. Over SSH, use the “Copy as command” button and paste the result into your terminal instead.',
  code: `${su(s)} install -m 644 ~/Downloads/${fileName} ${path}`,
});
