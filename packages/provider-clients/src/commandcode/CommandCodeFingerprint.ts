// Device fingerprint exactly shaped like the official Command Code CLI
// (`buildMachineFingerprint` / `hashSignal`, command-code@1.53.1).
//
// The raw signals (MachineGuid, MACs, hostname, git email) are fabricated
// deterministically from the provider key. Only their SHA-256 hashes ever
// leave the Worker. One key always maps to one device, across restarts,
// isolates and re-initialisations.

const FP_SALT = 'command-code:device-fingerprint:v1';

interface CpuProfile {
  model: string;
  cores: number;
  threads: number;
}

// cpuCount sent on the wire is the logical processor count
// (`os.cpus().length`), not physical cores; `cores` only feeds the
// deterministic pick label, matching the upstream proxy exactly.
const FINGERPRINT_CPUS: readonly CpuProfile[] = [
  { model: '12th Gen Intel(R) Core(TM) i7-12650H', cores: 10, threads: 16 },
  { model: '12th Gen Intel(R) Core(TM) i5-12400F', cores: 6, threads: 12 },
  { model: '12th Gen Intel(R) Core(TM) i9-12900K', cores: 16, threads: 24 },
  { model: '13th Gen Intel(R) Core(TM) i7-13700K', cores: 16, threads: 24 },
  { model: '13th Gen Intel(R) Core(TM) i5-13600K', cores: 14, threads: 20 },
  { model: '13th Gen Intel(R) Core(TM) i9-13900K', cores: 24, threads: 32 },
  { model: 'Intel(R) Core(TM) Ultra 7 155H', cores: 16, threads: 22 },
  { model: 'Intel(R) Core(TM) Ultra 9 285H', cores: 16, threads: 16 },
  { model: 'Intel(R) Core(TM) i9-14900K', cores: 24, threads: 32 },
  { model: 'Intel(R) Core(TM) i7-14700K', cores: 20, threads: 28 },
  { model: 'AMD Ryzen 7 7800X3D', cores: 8, threads: 16 },
  { model: 'AMD Ryzen 9 7950X', cores: 16, threads: 32 },
  { model: 'AMD Ryzen 5 7600', cores: 6, threads: 12 },
  { model: 'AMD Ryzen 9 7900X', cores: 12, threads: 24 },
  { model: 'AMD Ryzen 7 5800X3D', cores: 8, threads: 16 },
];
const FINGERPRINT_MEMS = [8, 16, 24, 32, 48, 64] as const;
const FINGERPRINT_TZS = [
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'America/Toronto',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Europe/Moscow',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Seoul',
  'Asia/Hong_Kong',
  'Australia/Sydney',
  'Pacific/Auckland',
] as const;
const FINGERPRINT_MAC_COUNT_RANGE = [2, 3, 4, 5] as const;
const FP_OS_USERS = ['dev', 'user', 'admin', 'coder', 'engineer', 'work'] as const;
const FP_MAIL_DOMAINS = ['gmail.com', 'outlook.com', 'qq.com', '163.com'] as const;

const DEVICE_PROFILE = {
  platform: 'win32',
  arch: 'x64',
  osRelease: '10.0.22631',
  isContainer: false,
} as const;

interface FingerprintComponents {
  machineIdHash: string;
  macHashes: string[];
  osUserHash: string;
  hostnameHash: string;
  gitEmailHash: string;
  platform: string;
  arch: string;
  osRelease: string;
  cpuModel: string;
  cpuCount: number;
  memGiB: number;
  isContainer: boolean;
  timezone: string;
  runtime: 'cli';
  collectorVersion: 1;
}

interface DeviceFingerprint {
  thumbmark: string;
  components: FingerprintComponents;
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return new Uint8Array(digest);
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  // Fixed-width digest comparison; Iterator.zip does not apply here.
  // eslint-disable-next-line unicorn/prefer-iterator-zip
  for (let i = 0; i < length; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

async function fingerprintHash(value: string): Promise<string> {
  const trimmed = value.trim();
  return trimmed ? toHex(await sha256Bytes(`${FP_SALT}\0${trimmed.toLowerCase()}`)) : '';
}

async function pickIndex(secret: string, salt: string, field: string, count: number, label: (index: number) => string): Promise<number> {
  let bestIndex = 0;
  let bestScore: Uint8Array | null = null;
  for (let index = 0; index < count; index += 1) {
    const score = await sha256Bytes(`${salt}\0${secret}\0${field}\0${label(index)}`);
    if (bestScore && compareBytes(score, bestScore) <= 0) {
      continue;
    }

    bestScore = score;
    bestIndex = index;
  }
  return bestIndex;
}

async function generateFingerprint(secret: string, salt = ''): Promise<DeviceFingerprint> {
  const cpuIndex = await pickIndex(secret, salt, 'cpu', FINGERPRINT_CPUS.length, (index) => {
    const cpu = FINGERPRINT_CPUS[index];
    return `${cpu.model}|${cpu.cores}`;
  });
  const cpu = FINGERPRINT_CPUS[cpuIndex];
  const memGiB =
    FINGERPRINT_MEMS[await pickIndex(secret, salt, 'mem', FINGERPRINT_MEMS.length, (index) => String(FINGERPRINT_MEMS[index]))];
  const timezone = FINGERPRINT_TZS[await pickIndex(secret, salt, 'timezone', FINGERPRINT_TZS.length, (index) => FINGERPRINT_TZS[index])];
  const macCount =
    FINGERPRINT_MAC_COUNT_RANGE[
      await pickIndex(secret, salt, 'macCount', FINGERPRINT_MAC_COUNT_RANGE.length, (index) => String(FINGERPRINT_MAC_COUNT_RANGE[index]))
    ];
  const osUser = FP_OS_USERS[await pickIndex(secret, salt, 'osUser', FP_OS_USERS.length, (index) => FP_OS_USERS[index])];
  const mailDomain =
    FP_MAIL_DOMAINS[await pickIndex(secret, salt, 'mailDomain', FP_MAIL_DOMAINS.length, (index) => FP_MAIL_DOMAINS[index])];

  const hex = async (field: string, bytes: number): Promise<string> => {
    const digest = await sha256Bytes(`${salt}\0${secret}\0${field}`);
    return toHex(digest.subarray(0, bytes));
  };
  const machineHex = await hex('machineId', 16);
  const machineId = `${machineHex.slice(0, 8)}-${machineHex.slice(8, 12)}-${machineHex.slice(12, 16)}-${machineHex.slice(16, 20)}-${machineHex.slice(20, 32)}`;
  const macs: string[] = [];
  for (let index = 0; index < macCount; index += 1) {
    const digest = await sha256Bytes(`${salt}\0${secret}\0mac${index}`);
    const bytes = digest.subarray(0, 6);
    macs.push([...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(':'));
  }
  macs.sort((a, b) => a.localeCompare(b));
  const hostnameHex = await hex('hostname', 4);
  const hostname = `DESKTOP-${hostnameHex.toUpperCase()}`;
  const gitEmail = `${osUser}.${await hex('gitEmail', 3)}@${mailDomain}`;

  const machineIdHash = await fingerprintHash(machineId);
  const macHashes: string[] = [];
  for (const mac of macs) {
    const hash = await fingerprintHash(mac);
    if (hash) macHashes.push(hash);
  }
  const osUserHash = await fingerprintHash(osUser);
  const hostnameHash = await fingerprintHash(hostname);
  const gitEmailHash = await fingerprintHash(gitEmail);

  const thumbSeed = [machineId.trim(), macs.join(','), machineId.trim() ? '' : hostname, machineId.trim() ? '' : cpu.model].filter(Boolean);
  const thumbmark = toHex(await sha256Bytes(`${FP_SALT}\0machine\0${thumbSeed.join('|') || 'unknown'}`));

  return {
    thumbmark,
    components: {
      machineIdHash,
      macHashes,
      osUserHash,
      hostnameHash,
      gitEmailHash,
      platform: DEVICE_PROFILE.platform,
      arch: DEVICE_PROFILE.arch,
      osRelease: DEVICE_PROFILE.osRelease,
      cpuModel: cpu.model,
      cpuCount: cpu.threads,
      memGiB,
      isContainer: DEVICE_PROFILE.isContainer,
      timezone,
      runtime: 'cli',
      collectorVersion: 1,
    },
  };
}

const SHA256_K = [
  0x42_8a_2f_98, 0x71_37_44_91, 0xb5_c0_fb_cf, 0xe9_b5_db_a5, 0x39_56_c2_5b, 0x59_f1_11_f1, 0x92_3f_82_a4, 0xab_1c_5e_d5, 0xd8_07_aa_98,
  0x12_83_5b_01, 0x24_31_85_be, 0x55_0c_7d_c3, 0x72_be_5d_74, 0x80_de_b1_fe, 0x9b_dc_06_a7, 0xc1_9b_f1_74, 0xe4_9b_69_c1, 0xef_be_47_86,
  0x0f_c1_9d_c6, 0x24_0c_a1_cc, 0x2d_e9_2c_6f, 0x4a_74_84_aa, 0x5c_b0_a9_dc, 0x76_f9_88_da, 0x98_3e_51_52, 0xa8_31_c6_6d, 0xb0_03_27_c8,
  0xbf_59_7f_c7, 0xc6_e0_0b_f3, 0xd5_a7_91_47, 0x06_ca_63_51, 0x14_29_29_67, 0x27_b7_0a_85, 0x2e_1b_21_38, 0x4d_2c_6d_fc, 0x53_38_0d_13,
  0x65_0a_73_54, 0x76_6a_0a_bb, 0x81_c2_c9_2e, 0x92_72_2c_85, 0xa2_bf_e8_a1, 0xa8_1a_66_4b, 0xc2_4b_8b_70, 0xc7_6c_51_a3, 0xd1_92_e8_19,
  0xd6_99_06_24, 0xf4_0e_35_85, 0x10_6a_a0_70, 0x19_a4_c1_16, 0x1e_37_6c_08, 0x27_48_77_4c, 0x34_b0_bc_b5, 0x39_1c_0c_b3, 0x4e_d8_aa_4a,
  0x5b_9c_ca_4f, 0x68_2e_6f_f3, 0x74_8f_82_ee, 0x78_a5_63_6f, 0x84_c8_78_14, 0x8c_c7_02_08, 0x90_be_ff_fa, 0xa4_50_6c_eb, 0xbe_f9_a3_f7,
  0xc6_71_78_f2,
];

/**
Synchronous SHA-256 for the few call sites that cannot await
`crypto.subtle` (the Anthropic translator's thinking-signature minting is
synchronous by design). Byte-identical to the async helper above.
*/
function sha256SyncBytes(value: string): Uint8Array {
  const input = new TextEncoder().encode(value);
  const bitLength = input.length * 8;
  const paddedLength = ((input.length + 9 + 63) >> 6) << 6 || 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_00_00_00_00));
  const rightRotate = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
  let h0 = 0x6a_09_e6_67,
    h1 = 0xbb_67_ae_85,
    h2 = 0x3c_6e_f3_72,
    h3 = 0xa5_4f_f5_3a;
  let h4 = 0x51_0e_52_7f,
    h5 = 0x9b_05_68_8c,
    h6 = 0x1f_83_d9_ab,
    h7 = 0x5b_e0_cd_19;
  const w: number[] = [];
  for (let block = 0; block < paddedLength; block += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rightRotate(w[i - 15], 7) ^ rightRotate(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rightRotate(w[i - 2], 17) ^ rightRotate(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = Math.trunc(w[i - 16] + s0 + w[i - 7] + s1);
    }
    let [a, b, c, d, e, f, g, h] = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (let i = 0; i < 64; i += 1) {
      const s1 = rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = Math.trunc(h + s1 + ch + SHA256_K[i] + w[i]);
      const s0 = rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = Math.trunc(s0 + maj);
      h = g;
      g = f;
      f = e;
      e = Math.trunc(d + temp1);
      d = c;
      c = b;
      b = a;
      a = Math.trunc(temp1 + temp2);
    }
    h0 = Math.trunc(h0 + a);
    h1 = Math.trunc(h1 + b);
    h2 = Math.trunc(h2 + c);
    h3 = Math.trunc(h3 + d);
    h4 = Math.trunc(h4 + e);
    h5 = Math.trunc(h5 + f);
    h6 = Math.trunc(h6 + g);
    h7 = Math.trunc(h7 + h);
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((word, index) => {
    outView.setUint32(index * 4, word >>> 0);
  });
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x80_00;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

export { DEVICE_PROFILE, FINGERPRINT_CPUS, bytesToBase64, generateFingerprint, sha256Bytes, sha256SyncBytes, toHex };
export type { DeviceFingerprint, FingerprintComponents };
