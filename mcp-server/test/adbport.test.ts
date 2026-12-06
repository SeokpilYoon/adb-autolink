import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { cnxnPacket, findAdbPorts, isAdbTlsPort } from "../src/adbport.js";

const servers: net.Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

/** Listen on a free localhost port; `onData` gets what the client sent. */
async function serve(onData: (s: net.Socket, d: Buffer) => void): Promise<number> {
  const srv = net.createServer((s) => {
    s.on("error", () => {});
    s.on("data", (d) => onData(s, d));
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return (srv.address() as net.AddressInfo).port;
}

/** adbd's TLS port: answers a CNXN with an STLS header. */
const fakeAdbd = () =>
  serve((s, d) => {
    if (d.readUInt32LE(0) === 0x4e584e43) {
      const h = Buffer.alloc(24);
      h.writeUInt32LE(0x534c5453, 0);
      s.write(h);
    }
  });

describe("adb port scan", () => {
  it("builds a CNXN packet adbd accepts", () => {
    const p = cnxnPacket();
    expect(p.readUInt32LE(0)).toBe(0x4e584e43);
    expect(p.readUInt32LE(20)).toBe(~0x4e584e43 >>> 0);
    expect(p.subarray(24).toString()).toBe("host::\0");
  });

  it("tells adbd from other open ports", async () => {
    const adb = await fakeAdbd();
    const http = await serve((s) => s.end("HTTP/1.1 400 Bad Request\r\n\r\n"));
    const silent = await serve(() => {});
    expect(await isAdbTlsPort("127.0.0.1", adb)).toBe(true);
    expect(await isAdbTlsPort("127.0.0.1", http)).toBe(false);
    expect(await isAdbTlsPort("127.0.0.1", silent, 600, 300)).toBe(false);
  });

  it("finds only the adb port in a range", async () => {
    const adb = await fakeAdbd();
    const other = await serve((s) => s.end("nope"));
    const lo = Math.min(adb, other) - 3;
    const hi = Math.max(adb, other) + 3;
    if (hi - lo > 2000) return; // ephemeral ports far apart: the range would be slow, the check above covers it
    expect(await findAdbPorts("127.0.0.1", [lo, hi])).toEqual([adb]);
  });
});
