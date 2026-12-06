import net from "node:net";
import { BEACON_PORT } from "./beacon.js";

/**
 * Finding a phone's Wireless debugging port by asking it directly, for when the companion app knows the
 * phone has Wireless debugging on but could not tell its port. adbd binds port 0, so the kernel picks it
 * from Linux's ephemeral range. Every open port is confirmed with the adb handshake: adbd answers a host
 * CNXN on its TLS port with STLS, which nothing else does, so other open ports are never `adb connect`ed
 * and never left behind as offline entries.
 */
export const ADB_PORT_RANGE: [number, number] = [32768, 60999];

const A_CNXN = 0x4e584e43;
const A_STLS = 0x534c5453;

/** A host CNXN message (version 0x01000001, so the checksum field is informational). */
export function cnxnPacket(): Buffer {
  const payload = Buffer.from("host::\0");
  const head = Buffer.alloc(24);
  head.writeUInt32LE(A_CNXN, 0);
  head.writeUInt32LE(0x01000001, 4);
  head.writeUInt32LE(256 * 1024, 8);
  head.writeUInt32LE(payload.length, 12);
  head.writeUInt32LE(payload.reduce((a, b) => a + b, 0), 16);
  head.writeUInt32LE(~A_CNXN >>> 0, 20);
  return Buffer.concat([head, payload]);
}

/** True when host:port answers the adb handshake with STLS (a Wireless debugging port). */
export function isAdbTlsPort(host: string, port: number, connectMs = 1_500, answerMs = 2_000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    let got = Buffer.alloc(0);
    let timer = setTimeout(() => done(false), connectMs);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      s.destroy();
      resolve(ok);
    };
    s.on("error", () => done(false));
    s.on("close", () => done(false));
    s.on("connect", () => {
      clearTimeout(timer);
      timer = setTimeout(() => done(false), answerMs);
      s.write(cnxnPacket());
    });
    s.on("data", (d) => {
      got = Buffer.concat([got, d]);
      if (got.length >= 4 && got.readUInt32LE(0) !== A_STLS) done(false);
      else if (got.length >= 4) done(true);
    });
  });
}

/**
 * Wireless debugging ports on `host`, by scanning [ADB_PORT_RANGE]. Usually one; empty if none answered.
 * Phones drop probes to closed ports instead of refusing them, and a phone in Wi-Fi power save can take
 * over half a second to answer, so each probe waits long and many run at once (about 20 s in all).
 */
export async function findAdbPorts(
  host: string,
  range: [number, number] = ADB_PORT_RANGE,
  concurrency = 2_048,
): Promise<number[]> {
  const ports: number[] = [];
  for (let p = range[0]; p <= range[1]; p++) if (p !== BEACON_PORT) ports.push(p);
  const found: number[] = [];
  let next = 0;
  const worker = async () => {
    while (next < ports.length) {
      const p = ports[next++]!;
      if (await isAdbTlsPort(host, p)) found.push(p);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ports.length) }, worker));
  return found.sort((a, b) => a - b);
}
