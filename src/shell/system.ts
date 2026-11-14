// État simulé de la machine, hors fichiers : processus, services, journal, réseau.
// Tout est inventé et tient dans un objet simple (rangé en JSON avec la session).
// Aucune information de la vraie machine n'est lue.

export interface Proc {
  pid: number;
  ppid: number;
  user: string;
  tty: string;
  command: string;
  /** Service systemd dont c'est le processus principal. */
  service?: string;
}

export interface Service {
  name: string;
  description: string;
  active: boolean;
  enabled: boolean;
  command: string;
  user: string;
  /** Port TCP écouté quand le service tourne. */
  port?: number;
}

export interface JournalEntry {
  time: number;
  unit: string;
  message: string;
}

export interface Iface {
  name: string;
  mac: string;
  address: string;
  prefix: number;
  up: boolean;
}

export interface SystemState {
  hostname: string;
  nextPid: number;
  procs: Proc[];
  services: Service[];
  journal: JournalEntry[];
  ifaces: Iface[];
  gateway: string;
  /** Machines qui répondent au ping : nom → adresse. */
  hosts: Array<[string, string]>;
  /** État des mots de passe : L = verrouillé, P = défini, NP = vide. */
  shadow: Array<[string, 'L' | 'P' | 'NP']>;
}

export const SYSTEM_LIMITS = { maxProcs: 300, maxServices: 60, maxJournal: 300 } as const;

const BASE_SERVICES: ReadonlyArray<[string, string, boolean, boolean, string, string, number?]> = [
  ['sshd', 'OpenSSH server daemon', true, true, '/usr/sbin/sshd -D', 'root', 22],
  ['crond', 'Command Scheduler', true, true, '/usr/sbin/crond -n', 'root'],
  ['firewalld', 'firewalld - dynamic firewall daemon', true, true, '/usr/bin/python3 -s /usr/sbin/firewalld --nofork --nopid', 'root'],
  ['chronyd', 'NTP client/server', true, true, '/usr/sbin/chronyd -F 2', 'chrony'],
  ['rsyslog', 'System Logging Service', true, true, '/usr/sbin/rsyslogd -n', 'root'],
  ['nginx', 'The nginx HTTP and reverse proxy server', false, false, 'nginx: master process /usr/sbin/nginx', 'root', 80],
];

export function createSystemState(clock: number): SystemState {
  const sys: SystemState = {
    hostname: 'trainux',
    nextPid: 700,
    procs: [
      { pid: 1, ppid: 0, user: 'root', tty: '?', command: '/usr/lib/systemd/systemd --switched-root --system' },
      { pid: 2, ppid: 0, user: 'root', tty: '?', command: '[kthreadd]' },
    ],
    services: [],
    journal: [],
    ifaces: [
      { name: 'lo', mac: '00:00:00:00:00:00', address: '127.0.0.1', prefix: 8, up: true },
      { name: 'eth0', mac: '52:54:00:12:34:56', address: '192.168.1.10', prefix: 24, up: true },
    ],
    gateway: '192.168.1.1',
    hosts: [
      ['localhost', '127.0.0.1'],
      ['trainux', '192.168.1.10'],
      ['passerelle', '192.168.1.1'],
      ['serveur-web', '192.168.1.20'],
    ],
    shadow: [
      ['root', 'L'],
      ['eleve', 'P'],
    ],
  };
  for (const [name, description, active, enabled, command, user, port] of BASE_SERVICES) {
    const service: Service = { name, description, active: false, enabled, command, user, ...(port === undefined ? {} : { port }) };
    sys.services.push(service);
    if (active) startService(sys, service, clock - 3600);
  }
  sys.nextPid = 1200;
  spawn(sys, { ppid: 1, user: 'eleve', tty: 'pts/0', command: '-bash' });
  return sys;
}

/** Ajoute un processus et retourne son numéro (0 si la limite est atteinte). */
export function spawn(sys: SystemState, proc: Omit<Proc, 'pid'>): number {
  if (sys.procs.length >= SYSTEM_LIMITS.maxProcs) return 0;
  const pid = sys.nextPid++;
  sys.procs.push({ pid, ...proc });
  return pid;
}

export function log(sys: SystemState, time: number, unit: string, message: string): void {
  sys.journal.push({ time, unit, message });
  if (sys.journal.length > SYSTEM_LIMITS.maxJournal) sys.journal.shift();
}

export function findService(sys: SystemState, name: string): Service | undefined {
  const bare = name.endsWith('.service') ? name.slice(0, -'.service'.length) : name;
  return sys.services.find((service) => service.name === bare);
}

export function startService(sys: SystemState, service: Service, time: number, journal = true): void {
  if (service.active) return;
  service.active = true;
  spawn(sys, { ppid: 1, user: service.user, tty: '?', command: service.command, service: service.name });
  if (journal) log(sys, time, service.name, `Started ${service.name}.service - ${service.description}.`);
}

export function stopService(sys: SystemState, service: Service, time: number): void {
  if (!service.active) return;
  service.active = false;
  sys.procs = sys.procs.filter((proc) => proc.service !== service.name);
  log(sys, time, service.name, `Stopped ${service.name}.service - ${service.description}.`);
}

export function servicePid(sys: SystemState, service: Service): number | undefined {
  return sys.procs.find((proc) => proc.service === service.name)?.pid;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const two = (n: number): string => String(n).padStart(2, '0');

/** Date simulée, toujours en UTC, dans quelques formats utiles. */
export function formatTime(seconds: number, style: 'ls' | 'log' | 'date' | 'iso'): string {
  const d = new Date(seconds * 1000);
  const hm = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
  const month = MONTHS[d.getUTCMonth()] as string;
  if (style === 'ls') return `${month} ${String(d.getUTCDate()).padStart(2)} ${hm}`;
  if (style === 'log') return `${month} ${two(d.getUTCDate())} ${hm}:${two(d.getUTCSeconds())}`;
  if (style === 'iso') return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${hm}:${two(d.getUTCSeconds())}`;
  return `${DAYS[d.getUTCDay()]} ${month} ${String(d.getUTCDate()).padStart(2)} ${hm}:${two(d.getUTCSeconds())} UTC ${d.getUTCFullYear()}`;
}
