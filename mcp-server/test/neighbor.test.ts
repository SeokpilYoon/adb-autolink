import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forgetAddress, loadKnownDevices, rememberDevice } from "../src/devices.js";
import { parseNeighborMac } from "../src/neighbor.js";

describe("parseNeighborMac", () => {
  it("reads Windows arp -a (any display language)", () => {
    const out = [
      "",
      "인터페이스: 192.168.219.100 --- 0x2c",
      "  인터넷 주소           물리적 주소           유형",
      "  192.168.219.101       bc-93-07-5d-32-b8     동적        ",
    ].join("\r\n");
    expect(parseNeighborMac(out, "192.168.219.101")).toBe("bc:93:07:5d:32:b8");
  });

  it("does not match a longer address that starts the same", () => {
    expect(parseNeighborMac("  192.168.219.105       c2-c2-8b-44-aa-97     dynamic", "192.168.219.10")).toBeUndefined();
    expect(parseNeighborMac("  192.168.219.10        c2-c2-8b-44-aa-97     dynamic", "192.168.219.1")).toBeUndefined();
  });

  it("reads macOS arp -n, padding short octets", () => {
    expect(parseNeighborMac("? (192.168.1.7) at 2:1a:b:c4:5:6 on en0 ifscope [ethernet]", "192.168.1.7")).toBe("02:1a:0b:c4:05:06");
    expect(parseNeighborMac("? (192.168.1.7) at (incomplete) on en0 ifscope [ethernet]", "192.168.1.7")).toBeUndefined();
  });

  it("reads Linux ip neigh", () => {
    expect(parseNeighborMac("192.168.1.7 dev wlan0 lladdr aa:bb:cc:dd:ee:ff REACHABLE", "192.168.1.7")).toBe("aa:bb:cc:dd:ee:ff");
    expect(parseNeighborMac("192.168.1.7 dev wlan0 FAILED", "192.168.1.7")).toBeUndefined();
  });

  it("ignores broadcast and empty entries", () => {
    expect(parseNeighborMac("  192.168.1.255         ff-ff-ff-ff-ff-ff     static", "192.168.1.255")).toBeUndefined();
    expect(parseNeighborMac("  192.168.1.9           00-00-00-00-00-00     invalid", "192.168.1.9")).toBeUndefined();
  });
});

describe("lastMac follows lastAddress", () => {
  const prevHome = process.env.ADB_AUTOLINK_HOME;
  beforeEach(() => {
    process.env.ADB_AUTOLINK_HOME = mkdtempSync(path.join(os.tmpdir(), "adbal-mac-"));
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.ADB_AUTOLINK_HOME;
    else process.env.ADB_AUTOLINK_HOME = prevHome;
  });

  it("keeps the MAC while the address stays, drops it when the address changes or is forgotten", () => {
    rememberDevice("SER1", { model: "SM-S926N", lastAddress: "192.168.1.5:40000" });
    rememberDevice("SER1", { lastMac: "aa:bb:cc:dd:ee:ff" });
    rememberDevice("SER1", { lastAddress: "192.168.1.5:40000" });
    expect(loadKnownDevices().SER1?.lastMac).toBe("aa:bb:cc:dd:ee:ff");
    rememberDevice("SER1", { lastAddress: "192.168.1.9:41000" });
    expect(loadKnownDevices().SER1?.lastMac).toBeUndefined();
    rememberDevice("SER1", { lastMac: "aa:bb:cc:dd:ee:ff" });
    forgetAddress("SER1");
    expect(loadKnownDevices().SER1?.lastMac).toBeUndefined();
  });
});
