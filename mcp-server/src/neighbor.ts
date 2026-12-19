import { execFile } from "node:child_process";

/**
 * The link-layer (MAC) address this PC's ARP / neighbour table holds for an IPv4 address on its LAN, or
 * undefined when there is none (not on a local subnet, no entry yet, or the tool is missing). Used to tell
 * whether the address a phone was last seen at now belongs to another device after DHCP moved the phone.
 * Phones use one randomised MAC per Wi-Fi network, which stays the same on that network.
 */
export function neighborMac(ip: string): Promise<string | undefined> {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return Promise.resolve(undefined);
  const [cmd, args] =
    process.platform === "win32" ? ["arp", ["-a", ip]] : process.platform === "linux" ? ["ip", ["neigh", "show", ip]] : ["arp", ["-n", ip]];
  return new Promise((resolve) =>
    execFile(cmd, args, { timeout: 3_000, windowsHide: true }, (e, out) => resolve(e ? undefined : parseNeighborMac(String(out), ip))),
  );
}

/** Pulls the MAC for `ip` out of `arp -a` (Windows), `arp -n` (macOS/BSD) or `ip neigh` (Linux) output. */
export function parseNeighborMac(output: string, ip: string): string | undefined {
  const esc = ip.replace(/\./g, "\\.");
  for (const line of output.split(/\r?\n/)) {
    if (!new RegExp(`(^|[\\s(])${esc}([\\s)]|$)`).test(line)) continue;
    const m = line.match(/(?:^|\s)([0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5})(?=\s|$)/i);
    if (!m) continue;
    const mac = m[1]!
      .split(/[:-]/)
      .map((o) => o.padStart(2, "0").toLowerCase())
      .join(":");
    if (mac === "00:00:00:00:00:00" || mac === "ff:ff:ff:ff:ff:ff") continue;
    return mac;
  }
  return undefined;
}
