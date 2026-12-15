import { FILE, collector, install, su } from './common.js';
import { share, formatMb } from '../memory.js';

const MiB = 1024 * 1024;

export function generate(s, plan) {
  const { settings, set } = collector('zfs');
  const mb = share(plan, 'zfs');
  const bytes = mb * MiB;
  set('arc', 'zfs_arc_max', bytes,
    s.zfsVersion === 'new' ? 'nearly all memory' : 'half of memory',
    `Limits the ZFS read cache to ${formatMb(mb)}. It gives memory back when programs ask, but often not fast enough for databases and virtual machines.`,
    { doc: 'https://openzfs.github.io/openzfs-docs/Performance%20and%20Tuning/Module%20Parameters.html' });

  const fileName = `zfs-${FILE}.conf`;
  const path = `/etc/modprobe.d/${fileName}`;
  const rebuild = { debian: 'update-initramfs -u -k all', rhel: 'dracut -f', suse: 'dracut -f', arch: 'mkinitcpio -P', alpine: 'mkinitfs' }[s.distro];
  const boot = s.zfsRoot === 'yes' && rebuild;

  const notes = [];
  if (s.platform === 'container') notes.push({ title: 'Set this on the host', body: 'Containers share the host\'s ZFS cache and cannot change it.' });
  if (s.zfsRoot === 'yes' && !rebuild) notes.push({ title: 'Rebuild your boot image', body: 'The system loads ZFS before it can read this file, so the boot image needs its own copy. Your distribution\'s documentation has the command.' });
  if (s.role === 'vmhost') notes.push({ title: 'Check what Proxmox already set', body: 'Recent Proxmox installers set their own limit in /etc/modprobe.d/zfs.conf. Remove that line so the two do not conflict.' });

  const item = plan.items.find((x) => x.id === 'zfs');
  if (item.manual && s.zfsMem * 1024 < mb) notes.push({ title: 'The limit was raised', body: `ZFS ignores a limit of 1/32 of your memory or less, so this uses ${formatMb(mb)}, the lowest it accepts.` });

  return {
    settings,
    notes,
    untouched: [
      { key: 'sync=disabled', why: 'Makes writes look fast by lying to programs about when data is safe. A power cut can lose or damage databases.' },
      { key: 'zfs_prefetch_disable', why: 'An old tip for slow systems. Reading ahead helps most workloads.' },
      { key: 'dedup=on', why: 'Needs a lot of memory and slows down writes. Compression is nearly always the better choice.' },
    ],
    steps: [
      { title: 'Look for an existing limit', body: 'If this prints a line from another file, remove that line so the two do not conflict.', code: 'grep -r zfs_arc_max /etc/modprobe.d/' },
      install(s, fileName, path),
      ...(boot ? [{ title: 'Update the boot image', body: 'The system loads ZFS before it can read this file, so the boot image needs its own copy.', code: `${su(s)} ${rebuild}` }] : []),
      { title: 'Apply it now', body: 'The file takes effect at the next boot. This sets the same limit straight away, though the cache may take a while to shrink.', code: `echo ${bytes} | ${su(s)} tee /sys/module/zfs/parameters/zfs_arc_max` },
      { title: 'Check that it worked', body: 'c_max is the limit and size is the current use, both in bytes.', code: 'awk \'$1=="c_max" || $1=="size"\' /proc/spl/kstat/zfs/arcstats' },
      { title: 'To undo it', body: 'Remove the file and reboot.', code: `${su(s)} rm -f ${path}\n${boot ? `${su(s)} ${rebuild}\n` : ''}${su(s)} reboot` },
    ],
    fileName,
    cmdPath: path,
    format: {
      path,
      sections: [['arc', 'Read cache']],
      line: () => ['options zfs ', '=', ''],
    },
  };
}
