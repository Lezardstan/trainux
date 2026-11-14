// Commandes sur la machine simulée : processus, services, journal, disque, réseau, aide.
// Tout ce qui est affiché vient de l'état inventé (system.ts), jamais du vrai serveur.

import type { CommandDef, Ctx } from '../shell.js';
import { findService, formatTime, log, servicePid, startService, stopService, type Proc, type Service } from '../system.js';
import type { Inode } from '../vfs.js';
import { human, joinPath, options, reason, sizeOf, toInt } from './util.js';

const procName = (proc: Proc): string => {
  const first = proc.command.split(' ')[0] as string;
  return first.replace(/^-/, '').replace(/:$/, '').split('/').pop() ?? first;
};

// --- Processus -----------------------------------------------------------------------------

const ps: CommandDef = {
  summary: { fr: 'liste les processus', en: 'list processes' },
  usage: 'ps [-e] [-f] [-u compte] [-p pid]   |   ps aux',
  run(ctx) {
    let letters = '';
    let user: string | undefined;
    let pid: number | undefined;
    for (let i = 0; i < ctx.args.length; i++) {
      const arg = ctx.args[i] as string;
      if (arg.startsWith('--')) return ctx.unsupportedOption(arg);
      const body = arg.replace(/^-/, '');
      if ((body === 'u' || body === 'U') && arg.startsWith('-') && ctx.args[i + 1] !== undefined) user = ctx.args[++i];
      else if (body === 'p' && ctx.args[i + 1] !== undefined) pid = Number(ctx.args[++i]);
      else letters += body;
    }
    const bad = [...letters].find((letter) => !'eAfauxlw'.includes(letter));
    if (bad !== undefined) return ctx.unsupportedOption(`-${bad}`);
    const everything = /[eA]/.test(letters) || (letters.includes('a') && letters.includes('x'));
    const bsd = letters.includes('u');
    const self: Proc = { pid: ctx.sys.nextPid, ppid: 1200, user: ctx.actor.name, tty: 'pts/0', command: `ps ${ctx.args.join(' ')}`.trim() };
    let procs = [...ctx.sys.procs, self];
    if (user !== undefined) procs = procs.filter((proc) => proc.user === user);
    else if (pid !== undefined) procs = procs.filter((proc) => proc.pid === pid);
    else if (!everything) procs = procs.filter((proc) => proc.tty === 'pts/0');
    const start = formatTime(ctx.fs.clock - 3600, 'ls').slice(7);
    if (bsd) {
      ctx.out('USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND\n');
      for (const proc of procs) {
        const vsz = 20000 + ((proc.pid * 37) % 200000);
        ctx.out(
          `${proc.user.padEnd(8)} ${String(proc.pid).padStart(7)}  0.0  0.${proc.pid % 9} ${String(vsz).padStart(6)} ${String(Math.floor(vsz / 9)).padStart(5)} ${proc.tty.padEnd(8)} ${proc === self ? 'R+' : proc.tty === '?' ? 'Ss' : 'Ss'}   ${start}   0:00 ${proc.command}\n`,
        );
      }
    } else if (letters.includes('f')) {
      ctx.out('UID          PID    PPID  C STIME TTY          TIME CMD\n');
      for (const proc of procs) {
        ctx.out(`${proc.user.padEnd(8)} ${String(proc.pid).padStart(7)} ${String(proc.ppid).padStart(7)}  0 ${start} ${proc.tty.padEnd(8)} 00:00:00 ${proc.command}\n`);
      }
    } else {
      ctx.out('    PID TTY          TIME CMD\n');
      for (const proc of procs) ctx.out(`${String(proc.pid).padStart(7)} ${proc.tty.padEnd(8)} 00:00:00 ${procName(proc)}\n`);
    }
    return procs.length === 0 ? 1 : 0;
  },
};

const SIGNALS: Readonly<Record<string, number>> = { HUP: 1, INT: 2, QUIT: 3, KILL: 9, USR1: 10, USR2: 12, TERM: 15, CONT: 18, STOP: 19 };
const FATAL = new Set([1, 2, 3, 9, 15]);

function parseSignal(text: string): number | null {
  const upper = text.toUpperCase().replace(/^SIG/, '');
  if (Object.hasOwn(SIGNALS, upper)) return SIGNALS[upper] as number;
  const n = toInt(text, 64);
  return n === null ? null : n;
}

/** Envoie un signal à un processus simulé. Retourne un message d'erreur, ou null. */
function signal(ctx: Ctx, proc: Proc, sig: number): string | null {
  if (!ctx.actor.root && proc.user !== ctx.actor.name) return 'Operation not permitted';
  if (!FATAL.has(sig) || proc.pid <= 2) {
    if (proc.pid <= 2 && FATAL.has(sig)) ctx.shell.flag('danger:kill-init');
    return null; // signal sans effet ici, ou processus du noyau : rien ne se passe
  }
  if (proc.command === '-bash') {
    // Le shell du joueur ignore TERM ; KILL ferme le terminal.
    if (sig === 9) ctx.shell.requestExit();
    return null;
  }
  ctx.sys.procs = ctx.sys.procs.filter((other) => other.pid !== proc.pid);
  if (proc.service !== undefined) {
    const service = findService(ctx.sys, proc.service);
    if (service !== undefined) {
      service.active = false;
      log(ctx.sys, ctx.fs.clock, service.name, `${service.name}.service: Main process exited, code=killed, status=${sig}/${Object.keys(SIGNALS).find((k) => SIGNALS[k] === sig)}`);
    }
  }
  return null;
}

const kill: CommandDef = {
  summary: { fr: 'envoie un signal à un processus', en: 'send a signal to a process' },
  usage: 'kill [-9 | -TERM | -s signal] pid...   (kill -l : liste des signaux)',
  run(ctx) {
    const args = [...ctx.args];
    let sig = 15;
    if (args[0] === '-l' || args[0] === '-L') {
      ctx.out(`${Object.entries(SIGNALS).map(([name, n]) => `${String(n).padStart(2)}) SIG${name}`).join('\n')}\n`);
      return 0;
    }
    if (args[0] === '-s' || (args[0]?.startsWith('-') && args[0] !== '--')) {
      const text = args[0] === '-s' ? args[1] : args[0]?.slice(1);
      args.splice(0, args[0] === '-s' ? 2 : 1);
      const parsed = text === undefined ? null : parseSignal(text);
      if (parsed === null) {
        ctx.err(`bash: kill: ${text ?? ''}: invalid signal specification\n`);
        return 1;
      }
      sig = parsed;
    }
    if (args[0] === '--') args.shift();
    if (args.length === 0) {
      ctx.err('kill: usage: kill [-s sigspec | -n signum | -sigspec] pid | jobspec ... or kill -l [sigspec]\n');
      return 2;
    }
    let status = 0;
    for (const text of args) {
      const pid = toInt(text);
      const proc = pid === null ? undefined : ctx.sys.procs.find((p) => p.pid === pid);
      const failure = pid === null ? 'arguments must be process or job IDs' : proc === undefined ? 'No such process' : signal(ctx, proc, sig);
      if (failure !== null) {
        ctx.err(pid === null ? `bash: kill: ${text}: ${failure}\n` : `bash: kill: (${pid}) - ${failure}\n`);
        status = 1;
      }
    }
    return status;
  },
};

const pgrep: CommandDef = {
  summary: { fr: 'cherche (pgrep) ou arrête (pkill) des processus par leur nom', en: 'find (pgrep) or stop (pkill) processes by name' },
  usage: 'pgrep [-l] [-u compte] nom   |   pkill [-9] [-u compte] nom',
  run(ctx) {
    const args = [...ctx.args];
    let sig = 15;
    if (ctx.name === 'pkill' && args[0] !== undefined && /^-(\d+|[A-Z]+)$/.test(args[0])) {
      const parsed = parseSignal(args.shift()?.slice(1) ?? '');
      if (parsed === null) return ctx.unsupportedOption(ctx.args[0] as string);
      sig = parsed;
    }
    const o = options({ ...ctx, args }, 'lfx', 'u', { 'list-name': 'l', full: 'f', exact: 'x', euid: 'u' });
    if (o === null) return 2;
    const pattern = o.rest[0];
    if (pattern === undefined && o.value('u') === undefined) {
      ctx.err(`${ctx.name}: no matching criteria specified\n`);
      return 2;
    }
    const found = ctx.sys.procs.filter((proc) => {
      const name = o.has('f') ? proc.command : procName(proc);
      return (o.value('u') === undefined || proc.user === o.value('u')) && (pattern === undefined || (o.has('x') ? name === pattern : name.includes(pattern)));
    });
    let status = found.length === 0 ? 1 : 0;
    for (const proc of found) {
      if (ctx.name === 'pgrep') {
        ctx.out(o.has('l') ? `${proc.pid} ${procName(proc)}\n` : `${proc.pid}\n`);
      } else {
        const failure = signal(ctx, proc, sig);
        if (failure !== null) {
          ctx.err(`pkill: killing pid ${proc.pid} failed: ${failure}\n`);
          status = 1;
        }
      }
    }
    return status;
  },
};

// --- Services --------------------------------------------------------------------------------

function unitStatus(ctx: Ctx, service: Service): void {
  const pid = servicePid(ctx.sys, service);
  const since = formatTime(ctx.fs.clock - 3600, 'iso');
  ctx.out(
    `${service.active ? '●' : '○'} ${service.name}.service - ${service.description}\n` +
      `     Loaded: loaded (/usr/lib/systemd/system/${service.name}.service; ${service.enabled ? 'enabled' : 'disabled'}; preset: ${service.enabled ? 'enabled' : 'disabled'})\n` +
      `     Active: ${service.active ? `active (running) since ${since} UTC` : 'inactive (dead)'}\n` +
      (pid === undefined ? '' : `   Main PID: ${pid} (${service.name})\n`),
  );
  const recent = ctx.sys.journal.filter((entry) => entry.unit === service.name).slice(-3);
  if (recent.length > 0) ctx.out('\n');
  for (const entry of recent) ctx.out(`${formatTime(entry.time, 'log')} ${ctx.sys.hostname} systemd[1]: ${entry.message}\n`);
}

const systemctl: CommandDef = {
  summary: { fr: 'gère les services', en: 'manage services' },
  usage: 'systemctl status|start|stop|restart|reload|enable|disable|is-active|is-enabled service...   |   systemctl list-units   |   systemctl list-unit-files',
  run(ctx) {
    const flags = new Set<string>();
    const words: string[] = [];
    for (const arg of ctx.args) {
      if (!arg.startsWith('-')) words.push(arg);
      else if (['--now', '--no-pager', '-l', '--full', '--all', '-a', '--type=service', '-t', '--quiet', '-q'].includes(arg)) flags.add(arg);
      else return ctx.unsupportedOption(arg);
    }
    const verb = words[0] ?? 'list-units';
    const units = words.slice(1).filter((word) => word !== 'service');
    const wants = '/etc/systemd/system/multi-user.target.wants';
    if (verb === 'list-units' || verb === 'list-unit-files') {
      const files = verb === 'list-unit-files';
      ctx.out(files ? 'UNIT FILE                 STATE    PRESET\n' : '  UNIT                 LOAD   ACTIVE   SUB     DESCRIPTION\n');
      const shown = ctx.sys.services.filter((service) => files || service.active || flags.has('--all') || flags.has('-a'));
      for (const service of shown) {
        const unit = `${service.name}.service`;
        ctx.out(
          files
            ? `${unit.padEnd(25)} ${(service.enabled ? 'enabled' : 'disabled').padEnd(8)} ${service.enabled ? 'enabled' : 'disabled'}\n`
            : `  ${unit.padEnd(20)} loaded ${service.active ? 'active   running' : 'inactive dead   '} ${service.description}\n`,
        );
      }
      ctx.out(`\n${shown.length} ${files ? 'unit files' : 'loaded units'} listed.\n`);
      return 0;
    }
    if (verb === 'daemon-reload') {
      if (!ctx.actor.root) {
        ctx.err('Failed to reload daemon: Access denied\n');
        return 1;
      }
      return 0;
    }
    const known = ['status', 'start', 'stop', 'restart', 'reload', 'enable', 'disable', 'is-active', 'is-enabled'];
    if (!known.includes(verb)) {
      return ctx.limitation(`action « ${verb} » non gérée (actions gérées : ${known.join(', ')}, list-units, list-unit-files, daemon-reload)`, `action "${verb}" is not handled (handled: ${known.join(', ')}, list-units, list-unit-files, daemon-reload)`);
    }
    if (units.length === 0) {
      if (verb === 'status') {
        ctx.out(`● ${ctx.sys.hostname}\n    State: running\n    Units: ${ctx.sys.services.length} loaded\n     Jobs: 0 queued\n   Failed: 0 units\n`);
        return 0;
      }
      ctx.err('Too few arguments.\n');
      return 1;
    }
    let status = 0;
    for (const unit of units) {
      const service = findService(ctx.sys, unit);
      const full = unit.endsWith('.service') ? unit : `${unit}.service`;
      if (service === undefined) {
        ctx.err(
          verb === 'status'
            ? `Unit ${full} could not be found.\n`
            : verb === 'is-active'
              ? 'inactive\n'
              : verb === 'is-enabled'
                ? `Failed to get unit file state for ${full}: No such file or directory\n`
                : `Failed to ${verb} ${full}: Unit ${full} not found.\n`,
        );
        status = verb === 'status' ? 4 : verb === 'is-active' ? 3 : verb === 'is-enabled' ? 1 : 5;
        continue;
      }
      if (verb === 'status') {
        unitStatus(ctx, service);
        if (!service.active) status = 3;
      } else if (verb === 'is-active') {
        ctx.out(service.active ? 'active\n' : 'inactive\n');
        if (!service.active) status = 3;
      } else if (verb === 'is-enabled') {
        ctx.out(service.enabled ? 'enabled\n' : 'disabled\n');
        if (!service.enabled) status = 1;
      } else if (!ctx.actor.root) {
        // Modifier un service demande les droits root (sudo).
        ctx.err(`Failed to ${verb} ${full}: Access denied\n`);
        status = 4;
      } else if (verb === 'start') {
        startService(ctx.sys, service, ctx.fs.clock);
      } else if (verb === 'stop') {
        stopService(ctx.sys, service, ctx.fs.clock);
      } else if (verb === 'restart') {
        stopService(ctx.sys, service, ctx.fs.clock);
        startService(ctx.sys, service, ctx.fs.clock);
      } else if (verb === 'reload') {
        if (!service.active) {
          ctx.err(`${full} is not active, cannot reload.\n`);
          status = 1;
        } else log(ctx.sys, ctx.fs.clock, service.name, `Reloaded ${full} - ${service.description}.`);
      } else if (verb === 'enable') {
        if (!service.enabled) ctx.err(`Created symlink '${wants}/${full}' → '/usr/lib/systemd/system/${full}'.\n`);
        service.enabled = true;
        if (flags.has('--now')) startService(ctx.sys, service, ctx.fs.clock);
      } else if (verb === 'disable') {
        if (service.enabled) ctx.err(`Removed '${wants}/${full}'.\n`);
        service.enabled = false;
        if (flags.has('--now')) stopService(ctx.sys, service, ctx.fs.clock);
      }
    }
    return status;
  },
};

const journalctl: CommandDef = {
  summary: { fr: 'affiche le journal du système', en: 'show the system journal' },
  usage: 'journalctl [-u service] [-n lignes] [-r] [--no-pager]',
  run(ctx) {
    const o = options(ctx, 'rexbPf', 'un', { unit: 'u', lines: 'n', reverse: 'r', 'no-pager': 'P', 'pager-end': 'e', boot: 'b', follow: 'f' });
    if (o === null) return 2;
    if (o.has('f')) return ctx.limitation('le suivi en continu (-f) n\'est pas simulé', 'continuous follow (-f) is not simulated');
    if (!ctx.actor.root && !ctx.actor.groups.includes('wheel')) {
      ctx.err('Hint: You are currently not seeing messages from other users and the system.\n-- No entries --\n');
      return 0;
    }
    let entries = ctx.sys.journal;
    const unit = o.value('u');
    if (unit !== undefined) {
      const bare = unit.replace(/\.service$/, '');
      entries = entries.filter((entry) => entry.unit === bare);
    }
    const count = o.value('n') === undefined ? null : toInt(o.value('n'));
    if (o.value('n') !== undefined && count === null) {
      ctx.err('Failed to parse lines \'' + o.value('n') + '\'\n');
      return 1;
    }
    if (count !== null) entries = count === 0 ? [] : entries.slice(-count);
    if (o.has('r')) entries = [...entries].reverse();
    if (entries.length === 0) ctx.out('-- No entries --\n');
    for (const entry of entries) ctx.out(`${formatTime(entry.time, 'log')} ${ctx.sys.hostname} systemd[1]: ${entry.message}\n`);
    return 0;
  },
};

// --- Disque ------------------------------------------------------------------------------------

const df: CommandDef = {
  summary: { fr: 'affiche l\'espace disque des systèmes de fichiers', en: 'show file system disk space' },
  usage: 'df [-h] [-T]',
  run(ctx) {
    const o = options(ctx, 'hTk', '', { 'human-readable': 'h', 'print-type': 'T' });
    if (o === null) return 2;
    const usedRoot = 2_150_000 + Math.ceil(ctx.fs.usage().bytes / 1024);
    const rows: Array<[string, string, number, number, string]> = [
      ['devtmpfs', 'devtmpfs', 4096, 0, '/dev'],
      ['tmpfs', 'tmpfs', 906_240, 0, '/dev/shm'],
      ['/dev/mapper/rl-root', 'xfs', 17_811_456, usedRoot, '/'],
      ['/dev/sda1', 'xfs', 983_040, 251_904, '/boot'],
    ];
    const show = (kib: number): string => (o.has('h') ? human(kib * 1024) : String(kib));
    const type = o.has('T');
    ctx.out(`${'Filesystem'.padEnd(20)}${type ? ' Type    ' : ''} ${(o.has('h') ? 'Size' : '1K-blocks').padStart(9)} ${'Used'.padStart(8)} ${(o.has('h') ? 'Avail' : 'Available').padStart(9)} Use% Mounted on\n`);
    for (const [device, kind, size, used, mount] of rows) {
      const percent = `${Math.ceil((used / size) * 100)}%`;
      ctx.out(`${device.padEnd(20)}${type ? ` ${kind.padEnd(8)}` : ''} ${show(size).padStart(9)} ${show(used).padStart(8)} ${show(size - used).padStart(9)} ${percent.padStart(4)} ${mount}\n`);
    }
    return 0;
  },
};

const du: CommandDef = {
  summary: { fr: 'affiche la taille occupée par des fichiers ou des dossiers', en: 'show the space used by files or directories' },
  usage: 'du [-s] [-h] [-a] [chemin...]',
  run(ctx) {
    const o = options(ctx, 'shak', '', { summarize: 's', 'human-readable': 'h', all: 'a' });
    if (o === null) return 2;
    let status = 0;
    const show = (kib: number, path: string): void => ctx.out(`${o.has('h') ? human(kib * 1024) : kib}\t${path}\n`);
    const measure = (path: string, depth: number): number => {
      let inode: Inode;
      try {
        inode = ctx.fs.resolve(ctx.actor, ctx.cwd, path, false);
      } catch (error) {
        ctx.err(`du: cannot access '${path}': ${reason(error)}\n`);
        status = 1;
        return 0;
      }
      if (inode.type !== 'dir') {
        const kib = Math.ceil(sizeOf(inode) / 4096) * 4;
        if (depth === 0 || (o.has('a') && !o.has('s'))) show(kib, path);
        return kib;
      }
      let total = 0;
      try {
        for (const name of ctx.fs.readdir(ctx.actor, ctx.cwd, path)) total += measure(joinPath(path, name), depth + 1);
      } catch (error) {
        ctx.err(`du: cannot read directory '${path}': ${reason(error)}\n`);
        status = 1;
      }
      if (depth === 0 || !o.has('s')) show(total, path);
      return total;
    };
    for (const path of o.rest.length === 0 ? ['.'] : o.rest) measure(path, 0);
    return status;
  },
};

// --- Informations système ---------------------------------------------------------------------

const KERNEL = '6.12.0-55.9.1.el10_0.x86_64';

const uname: CommandDef = {
  summary: { fr: 'affiche des informations sur le système', en: 'print system information' },
  usage: 'uname [-a] [-s] [-n] [-r] [-m] [-o]',
  run(ctx) {
    const o = options(ctx, 'asnrvmpio', '', { all: 'a', 'kernel-name': 's', nodename: 'n', 'kernel-release': 'r', machine: 'm', 'operating-system': 'o' });
    if (o === null) return 2;
    const parts: Array<[string, string]> = [
      ['s', 'Linux'], ['n', ctx.sys.hostname], ['r', KERNEL], ['v', '#1 SMP PREEMPT_DYNAMIC'], ['m', 'x86_64'], ['p', 'x86_64'], ['i', 'x86_64'], ['o', 'GNU/Linux'],
    ];
    const chosen = parts.filter(([letter]) => (o.has('a') ? !'pi'.includes(letter) : o.has(letter)));
    ctx.out(`${(chosen.length === 0 ? ['Linux'] : chosen.map(([, value]) => value)).join(' ')}\n`);
    return 0;
  },
};

function setHostname(ctx: Ctx, name: string): number {
  if (!ctx.actor.root) {
    ctx.err(ctx.name === 'hostname' ? 'hostname: you must be root to change the host name\n' : 'Could not set static hostname: Access denied\n');
    return 1;
  }
  if (!/^[A-Za-z0-9]([A-Za-z0-9.-]{0,62})$/.test(name)) {
    ctx.err(`${ctx.name}: the specified hostname is invalid\n`);
    return 1;
  }
  ctx.sys.hostname = name;
  ctx.shell.env.set('HOSTNAME', name);
  if (ctx.name === 'hostnamectl') ctx.fs.writeFile(ctx.actor, '/', '/etc/hostname', `${name}\n`);
  return 0;
}

const hostname: CommandDef = {
  summary: { fr: 'affiche ou change le nom de la machine', en: 'show or set the host name' },
  usage: 'hostname [-I] [nouveau_nom]',
  run(ctx) {
    const o = options(ctx, 'Isf', '', { 'all-ip-addresses': 'I', short: 's', fqdn: 'f' });
    if (o === null) return 2;
    if (o.has('I')) ctx.out(`${ctx.sys.ifaces.filter((iface) => iface.name !== 'lo' && iface.up).map((iface) => iface.address).join(' ')} \n`);
    else if (o.rest[0] !== undefined) return setHostname(ctx, o.rest[0]);
    else ctx.out(`${ctx.sys.hostname}\n`);
    return 0;
  },
};

const hostnamectl: CommandDef = {
  summary: { fr: 'affiche ou change durablement le nom de la machine', en: 'show or permanently set the host name' },
  usage: 'hostnamectl [status]   |   hostnamectl set-hostname nom   |   hostnamectl hostname nom',
  run(ctx) {
    const verb = ctx.args[0] ?? 'status';
    if (verb === 'status' || (verb === 'hostname' && ctx.args[1] === undefined)) {
      ctx.out(
        verb === 'hostname'
          ? `${ctx.sys.hostname}\n`
          : ` Static hostname: ${ctx.sys.hostname}\n       Icon name: computer-vm\n         Chassis: vm\n  Virtualization: kvm\nOperating System: Rocky Linux 10.0 (Red Quartz)\n          Kernel: Linux ${KERNEL}\n    Architecture: x86-64\n`,
      );
      return 0;
    }
    if ((verb === 'set-hostname' || verb === 'hostname') && ctx.args[1] !== undefined) return setHostname(ctx, ctx.args[1]);
    return ctx.unsupportedOption(verb);
  },
};

const date: CommandDef = {
  summary: { fr: 'affiche la date et l\'heure (simulées)', en: 'print the (simulated) date and time' },
  usage: 'date [+format]   (format : %Y %m %d %H %M %S %F %T %s)',
  run(ctx) {
    const args = ctx.args.filter((arg) => arg !== '-u' && arg !== '--utc');
    const format = args[0];
    if (format === undefined) {
      ctx.out(`${formatTime(ctx.fs.clock, 'date')}\n`);
      return 0;
    }
    if (!format.startsWith('+') || args.length > 1) return ctx.unsupportedOption(format);
    const iso = formatTime(ctx.fs.clock, 'iso'); // AAAA-MM-JJ HH:MM:SS
    const fields: Record<string, string> = {
      Y: iso.slice(0, 4), m: iso.slice(5, 7), d: iso.slice(8, 10), H: iso.slice(11, 13), M: iso.slice(14, 16), S: iso.slice(17, 19),
      F: iso.slice(0, 10), T: iso.slice(11), s: String(ctx.fs.clock), n: '\n', '%': '%',
    };
    let unknown: string | null = null;
    const text = format.slice(1).replace(/%(.)/g, (all, key: string) => {
      if (Object.hasOwn(fields, key)) return fields[key] as string;
      unknown = all;
      return all;
    });
    if (unknown !== null) return ctx.unsupportedOption(unknown);
    ctx.out(`${text}\n`);
    return 0;
  },
};

const uptime: CommandDef = {
  summary: { fr: 'affiche depuis quand la machine tourne', en: 'show how long the machine has been running' },
  run(ctx) {
    ctx.out(` ${formatTime(ctx.fs.clock, 'iso').slice(11)} up  1:00,  1 user,  load average: 0.00, 0.01, 0.05\n`);
    return 0;
  },
};

const free: CommandDef = {
  summary: { fr: 'affiche la mémoire utilisée et disponible', en: 'show used and available memory' },
  usage: 'free [-h] [-m]',
  run(ctx) {
    const o = options(ctx, 'hmk', '', { human: 'h', mebi: 'm' });
    if (o === null) return 2;
    const show = (kib: number): string => (o.has('h') ? `${human(kib * 1024)}i` : String(o.has('m') ? Math.round(kib / 1024) : kib)).padStart(11);
    ctx.out(`${''.padEnd(7)}${['total', 'used', 'free', 'shared', 'buff/cache', 'available'].map((title) => title.padStart(11)).join(' ')}\n`);
    ctx.out(`Mem:   ${[1_812_480, 412_672, 1_021_952, 9_216, 530_432, 1_399_808].map(show).join(' ')}\n`);
    ctx.out(`Swap:  ${[2_097_148, 0, 2_097_148].map(show).join(' ')}\n`);
    return 0;
  },
};

// --- Réseau ------------------------------------------------------------------------------------

const ip: CommandDef = {
  summary: { fr: 'affiche les interfaces, adresses et routes', en: 'show interfaces, addresses and routes' },
  usage: 'ip [-br] addr [show [interface]]   |   ip [-br] link   |   ip route',
  run(ctx) {
    const brief = ctx.args.some((arg) => arg === '-br' || arg === '-brief');
    const words = ctx.args.filter((arg) => !['-br', '-brief', '-c', '-4', '-color'].includes(arg));
    const bad = words.find((word) => word.startsWith('-'));
    if (bad !== undefined) return ctx.unsupportedOption(bad);
    const object = words[0] ?? '';
    const rest = words.slice(1).filter((word) => !['show', 'list', 'dev'].includes(word));
    const isAddr = ['a', 'addr', 'address'].some((name) => name === object);
    const isLink = ['l', 'link'].some((name) => name === object);
    if (isAddr || isLink) {
      if (rest.some((word) => ['add', 'del', 'set', 'flush', 'change'].includes(word))) {
        return ctx.limitation('la modification du réseau n\'est pas simulée', 'changing the network is not simulated');
      }
      const ifaces = ctx.sys.ifaces.filter((iface) => rest.length === 0 || iface.name === rest[0]);
      if (ifaces.length === 0) {
        ctx.err(`Device "${rest[0]}" does not exist.\n`);
        return 1;
      }
      ifaces.forEach((iface) => {
        const index = ctx.sys.ifaces.indexOf(iface) + 1;
        const loop = iface.name === 'lo';
        const state = loop ? 'UNKNOWN' : iface.up ? 'UP' : 'DOWN';
        const flags = loop ? 'LOOPBACK,UP,LOWER_UP' : iface.up ? 'BROADCAST,MULTICAST,UP,LOWER_UP' : 'BROADCAST,MULTICAST';
        if (brief) {
          ctx.out(`${iface.name.padEnd(16)} ${state.padEnd(14)} ${isAddr ? `${iface.address}/${iface.prefix}` : `${iface.mac} <${flags}>`}\n`);
          return;
        }
        ctx.out(`${index}: ${iface.name}: <${flags}> mtu ${loop ? 65536 : 1500} qdisc ${loop ? 'noqueue' : 'fq_codel'} state ${state} group default qlen 1000\n`);
        ctx.out(`    link/${loop ? 'loopback' : 'ether'} ${iface.mac} brd ${loop ? '00:00:00:00:00:00' : 'ff:ff:ff:ff:ff:ff'}\n`);
        if (isAddr) {
          const brd = loop ? '' : ` brd ${iface.address.split('.').slice(0, 3).join('.')}.255`;
          ctx.out(`    inet ${iface.address}/${iface.prefix}${brd} scope ${loop ? 'host' : 'global noprefixroute'} ${iface.name}\n       valid_lft forever preferred_lft forever\n`);
        }
      });
      return 0;
    }
    if (['r', 'route'].includes(object)) {
      if (rest.length > 0) return ctx.limitation('la modification des routes n\'est pas simulée', 'changing routes is not simulated');
      const eth = ctx.sys.ifaces.find((iface) => iface.name !== 'lo');
      if (eth !== undefined) {
        const network = `${eth.address.split('.').slice(0, 3).join('.')}.0/${eth.prefix}`;
        ctx.out(`default via ${ctx.sys.gateway} dev ${eth.name} proto static metric 100\n${network} dev ${eth.name} proto kernel scope link src ${eth.address} metric 100\n`);
      }
      return 0;
    }
    if (object === '') {
      ctx.err('Usage: ip [ OPTIONS ] OBJECT { COMMAND | help }\n');
      return 255;
    }
    return ctx.limitation(`objet « ${object} » non géré (objets gérés : addr, link, route)`, `object "${object}" is not handled (handled: addr, link, route)`);
  },
};

const ping: CommandDef = {
  summary: { fr: 'teste si une machine répond', en: 'test whether a host answers' },
  usage: 'ping [-c nombre] machine',
  run(ctx) {
    const o = options(ctx, 'nq4', 'ciW', { count: 'c' });
    if (o === null) return 2;
    const host = o.rest[0];
    if (host === undefined) {
      ctx.err('ping: usage error: Destination address required\n');
      return 2;
    }
    const asked = o.value('c') === undefined ? null : toInt(o.value('c'));
    if (o.value('c') !== undefined && (asked === null || asked === 0)) {
      ctx.err(`ping: invalid argument: '${o.value('c')}'\n`);
      return 2;
    }
    // Sans -c, un vrai ping ne s'arrête pas : le simulateur s'arrête après 4 paquets.
    const count = Math.min(asked ?? 4, 10);
    const local = ctx.sys.ifaces.map((iface) => iface.address);
    const names = new Map(ctx.sys.hosts);
    const isAddress = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    const address = isAddress ? host : names.get(host);
    if (address === undefined) {
      ctx.err(`ping: ${host}: Name or service not known\n`);
      return 2;
    }
    const alive = local.includes(address) || address.startsWith('127.') || [...names.values()].includes(address);
    const near = address.split('.').slice(0, 3).join('.') === (ctx.sys.ifaces[1]?.address ?? '').split('.').slice(0, 3).join('.');
    ctx.out(`PING ${host} (${address}) 56(84) bytes of data.\n`);
    for (let seq = 1; seq <= count; seq++) {
      if (alive) {
        const ms = local.includes(address) || address.startsWith('127.') ? `0.0${3 + seq}` : `0.${40 + ((seq * 7) % 50)}`;
        ctx.out(`64 bytes from ${address}: icmp_seq=${seq} ttl=64 time=${ms} ms\n`);
      } else if (near) {
        ctx.out(`From ${ctx.sys.ifaces[1]?.address} icmp_seq=${seq} Destination Host Unreachable\n`);
      }
    }
    ctx.out(`\n--- ${host} ping statistics ---\n${count} packets transmitted, ${alive ? count : 0} received, ${alive ? 0 : 100}% packet loss, time ${(count - 1) * 1000}ms\n`);
    if (asked === null) ctx.out(ctx.shell.locale === 'fr' ? '[trainux: arrêt automatique après 4 paquets]\n' : '[trainux: stopped automatically after 4 packets]\n');
    return alive ? 0 : 1;
  },
};

const PORT_NAMES: Readonly<Record<number, string>> = { 22: 'ssh', 80: 'http', 443: 'https', 323: '323' };

const ss: CommandDef = {
  summary: { fr: 'liste les ports en écoute et les connexions', en: 'list listening ports and connections' },
  usage: 'ss [-t] [-u] [-l] [-n] [-p] [-a]',
  run(ctx) {
    const o = options(ctx, 'tulnpaH', '', { tcp: 't', udp: 'u', listening: 'l', numeric: 'n', processes: 'p', all: 'a' });
    if (o === null) return 2;
    const tcp = o.has('t') || !o.has('u');
    const udp = o.has('u') || !o.has('t');
    const listening = o.has('l') || o.has('a');
    const port = (n: number): string => (o.has('n') ? String(n) : (PORT_NAMES[n] ?? String(n)));
    const users = (service: Service): string => {
      const pid = servicePid(ctx.sys, service);
      // Comme sous Linux : les processus des autres comptes ne sont visibles que par root.
      return o.has('p') && ctx.actor.root && pid !== undefined ? ` users:(("${service.name}",pid=${pid},fd=3))` : '';
    };
    if (!o.has('H')) ctx.out('Netid State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process\n');
    const row = (netid: string, state: string, local: string, peer: string, extra: string): void =>
      ctx.out(`${netid.padEnd(5)} ${state.padEnd(6)} 0      ${netid === 'tcp' && state === 'LISTEN' ? '128' : '0  '}    ${local.padStart(18)} ${peer.padStart(18)}${extra}\n`);
    for (const service of ctx.sys.services) {
      if (!service.active) continue;
      if (service.name === 'chronyd' && udp && listening) row('udp', 'UNCONN', `127.0.0.1:${port(323)}`, '0.0.0.0:*', users(service));
      if (service.port === undefined || !tcp) continue;
      if (listening) {
        row('tcp', 'LISTEN', `0.0.0.0:${port(service.port)}`, '0.0.0.0:*', users(service));
        row('tcp', 'LISTEN', `[::]:${port(service.port)}`, '[::]:*', users(service));
      }
      if (service.name === 'sshd' && !o.has('l')) row('tcp', 'ESTAB', `192.168.1.10:${port(22)}`, '192.168.1.42:51234', users(service));
    }
    return 0;
  },
};

// --- Aide et divers -------------------------------------------------------------------------------

const man: CommandDef = {
  summary: { fr: 'affiche l\'aide d\'une commande du simulateur', en: 'show the help of a simulator command' },
  usage: 'man commande',
  run(ctx) {
    const name = ctx.args[0];
    if (name === undefined) {
      ctx.err('What manual page do you want?\nFor example, try \'man man\'.\n');
      return 1;
    }
    const definition = ctx.shell.commands.get(name);
    if (definition === undefined) {
      ctx.err(`No manual entry for ${name}\n`);
      return 16;
    }
    const fr = ctx.shell.locale === 'fr';
    ctx.out(`${fr ? 'NOM' : 'NAME'}\n       ${name} - ${definition.summary[ctx.shell.locale]}\n\n${fr ? 'UTILISATION' : 'SYNOPSIS'}\n       ${definition.usage ?? name}\n\n`);
    ctx.out(fr ? 'Aide réduite : seules les options listées ici sont gérées par le simulateur.\n' : 'Short help: only the options listed here are handled by the simulator.\n');
    return 0;
  },
};

const history: CommandDef = {
  summary: { fr: 'affiche les commandes déjà tapées', en: 'show the commands already typed' },
  usage: 'history [-c]',
  run(ctx) {
    if (ctx.args[0] === '-c') {
      ctx.shell.history.length = 0;
      return 0;
    }
    if (ctx.args[0] !== undefined && toInt(ctx.args[0]) === null) return ctx.unsupportedOption(ctx.args[0]);
    const count = toInt(ctx.args[0]) ?? ctx.shell.history.length;
    const first = Math.max(0, ctx.shell.history.length - count);
    ctx.shell.history.slice(first).forEach((line, index) => ctx.out(`${String(first + index + 1).padStart(5)}  ${line}\n`));
    return 0;
  },
};

const which: CommandDef = {
  summary: { fr: 'indique où se trouve une commande', en: 'tell where a command is' },
  usage: 'which commande...',
  run(ctx) {
    let status = 0;
    for (const name of ctx.args.filter((arg) => !arg.startsWith('-'))) {
      if (ctx.shell.commands.has(name)) ctx.out(`/usr/bin/${name}\n`);
      else {
        ctx.err(`/usr/bin/which: no ${name} in (${ctx.shell.env.get('PATH') ?? ''})\n`);
        status = 1;
      }
    }
    return status;
  },
};

const exit: CommandDef = {
  summary: { fr: 'ferme le terminal', en: 'close the terminal' },
  run(ctx) {
    ctx.shell.requestExit();
    ctx.out('logout\n');
    return 0;
  },
};

const sleep: CommandDef = {
  summary: { fr: 'attend (sans délai réel dans le simulateur)', en: 'wait (no real delay in the simulator)' },
  usage: 'sleep secondes',
  run(ctx) {
    if (ctx.args[0] === undefined || !/^\d+(\.\d+)?[smhd]?$/.test(ctx.args[0])) {
      ctx.err(ctx.args[0] === undefined ? 'sleep: missing operand\n' : `sleep: invalid time interval '${ctx.args[0]}'\n`);
      return 1;
    }
    return 0;
  },
};

export const MACHINE_COMMANDS: ReadonlyArray<[string, CommandDef]> = [
  ['ps', ps],
  ['kill', kill],
  ['pgrep', pgrep],
  ['pkill', pgrep],
  ['systemctl', systemctl],
  ['journalctl', journalctl],
  ['df', df],
  ['du', du],
  ['uname', uname],
  ['hostname', hostname],
  ['hostnamectl', hostnamectl],
  ['date', date],
  ['uptime', uptime],
  ['free', free],
  ['ip', ip],
  ['ping', ping],
  ['ss', ss],
  ['man', man],
  ['history', history],
  ['which', which],
  ['exit', exit],
  ['logout', exit],
  ['sleep', sleep],
];
