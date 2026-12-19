import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { runAdb } from "./adb.js";
import {
  type BeaconReply,
  beaconSession,
  beaconToken,
  isLocalAddress,
  mac,
  queryLegacyBeacon,
  sameMac,
  scanBeacons,
  subnetHosts,
  wakeKey,
  wakeTargets,
} from "./beacon.js";
import { findAdbPorts } from "./adbport.js";
import { neighborMac } from "./neighbor.js";
import { parseProofs, proveCommand } from "./companion.js";
import { latestReport } from "./checkpoints.js";
import { IS_MAC, type IosDevice, isAvailable, listIosDevices } from "./ios.js";
import { COMPANION_APP_NAME } from "./config.js";
import {
  type AliasMap,
  type DeviceCandidate,
  DeviceSelectionError,
  describeCandidate,
  displayName,
  ensureAutoAlias,
  forgetAddress,
  loadAliases,
  loadKnownDevices,
  marketNameForModel,
  matchSelector,
  normalizeModelCode,
  planConnect,
  rememberDevice,
  resolveDevice,
  uniquePhysical,
} from "./devices.js";
import {
  type AdbDeviceEntry,
  type MdnsService,
  connectServices,
  isAddressSerial,
  isMdnsSerial,
  parseConnectOutput,
  parseDevicesList,
  parseMdnsServices,
  serialFromInstance,
  splitHostPort,
} from "./parse.js";
import { guideUrl, t } from "./i18n.js";

/** ip:port → ro.serialno (ports change per session, so this never goes stale for a live address). */
const addressSerialCache = new Map<string, string>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface DeviceInfo extends DeviceCandidate {
  entry?: AdbDeviceEntry;
  mdns?: MdnsService;
}

/** ro.product.marketname, else ro.product.model; "" if neither answers. */
async function reportedProductName(serial: string): Promise<string> {
  for (const prop of ["ro.product.marketname", "ro.product.model"]) {
    try {
      const r = await runAdb(["shell", "getprop", prop], { serial, timeoutMs: 5_000 });
      const v = r.stdout.trim();
      // Comes from the device and ends up in saved lists the model reads: a name, nothing else.
      if (/^[\p{L}\p{N} +()._-]{1,40}$/u.test(v)) return v;
    } catch {
      // try the next one
    }
  }
  return "";
}

/** `adb devices -l` with physical serials filled in. */
export async function listAdbDevices(): Promise<DeviceInfo[]> {
  const { stdout } = await runAdb(["devices", "-l"], { timeoutMs: 15_000 });
  const entries = parseDevicesList(stdout);
  const known = loadKnownDevices();
  const result: DeviceInfo[] = [];
  for (const e of entries) {
    const info: DeviceInfo = { serial: e.serial, state: e.state, entry: e };
    if (e.model) info.model = e.model;
    if (isMdnsSerial(e.serial)) {
      const s = serialFromInstance(e.serial);
      if (s) info.physicalSerial = s;
    } else if (isAddressSerial(e.serial)) {
      info.address = e.serial;
      let phys = addressSerialCache.get(e.serial);
      if (!phys && e.state === "device") {
        try {
          const r = await runAdb(["shell", "getprop", "ro.serialno"], { serial: e.serial, timeoutMs: 5_000 });
          phys = r.stdout.trim() || undefined;
          if (phys) addressSerialCache.set(e.serial, phys);
        } catch {
          // leave unknown
        }
      }
      if (phys) info.physicalSerial = phys;
    } else {
      info.physicalSerial = e.serial;
    }
    if (info.physicalSerial) {
      const k = known[info.physicalSerial];
      if (!info.model && k?.model) info.model = k.model;
      let marketName = k?.marketName;
      // Phones outside the Galaxy table: ask once for the name people use ("Pixel 8"), before the
      // auto alias is chosen. An empty string records that the phone has none.
      if (marketName === undefined && e.state === "device" && !marketNameForModel(info.model)) {
        marketName = await reportedProductName(e.serial);
      }
      if (marketName) info.marketName = marketName;
      if (e.state === "device" && (e.model || info.address)) {
        rememberDevice(info.physicalSerial, { model: e.model, product: e.product, lastAddress: info.address, marketName });
      }
    }
    result.push(info);
  }
  return result;
}

let serverStarted = false;

/** `adb mdns services`, `_adb-tls-connect._tcp` entries only, enriched from remembered devices. */
export async function discoverMdns(): Promise<DeviceInfo[]> {
  let stdout = "";
  try {
    // A freshly started adb server often reports no services on its first query; start it explicitly first.
    if (!serverStarted) {
      const r = await runAdb(["start-server"], { timeoutMs: 15_000, allowFailure: true });
      serverStarted = r.code === 0;
    }
    stdout = (await runAdb(["mdns", "services"], { timeoutMs: 6_000, allowFailure: true })).stdout;
  } catch {
    return [];
  }
  const known = loadKnownDevices();
  return connectServices(parseMdnsServices(stdout)).map((svc) => {
    const info: DeviceInfo = { serial: "", address: svc.address, state: "discovered", mdns: svc };
    if (svc.serial) {
      info.physicalSerial = svc.serial;
      const model = known[svc.serial]?.model;
      if (model) info.model = model;
    }
    return info;
  });
}

const online = (d: DeviceInfo) => d.state === "device";

export function troubleshootingHint(): string {
  return `${t("hint.troubleshoot", COMPANION_APP_NAME)}\n${t("hint.guide", guideUrl())}`;
}

async function adbConnect(address: string, timeoutMs = 10_000): Promise<{ ok: boolean; message: string }> {
  try {
    const r = await runAdb(["connect", address], { timeoutMs, allowFailure: true });
    return parseConnectOutput(`${r.stdout}\n${r.stderr}`);
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

export async function adbDisconnect(serial: string): Promise<string> {
  const r = await runAdb(["disconnect", serial], { timeoutMs: 5_000, allowFailure: true });
  addressSerialCache.delete(serial);
  return `${r.stdout}${r.stderr}`.trim();
}

/** Disconnect offline wireless transports that belong to the same phone (same physical serial or host, different port). */
async function cleanupStale(devices: DeviceInfo[], target: DeviceInfo, log: string[]): Promise<void> {
  const host = target.address ? splitHostPort(target.address)?.host : undefined;
  for (const d of devices) {
    if (d.state === "device") continue;
    if (!isAddressSerial(d.serial) && !isMdnsSerial(d.serial)) continue;
    if (d.serial === target.address) continue;
    const samePhys = !!target.physicalSerial && d.physicalSerial === target.physicalSerial;
    const sameHost = !!host && !!d.address && splitHostPort(d.address)?.host === host;
    if (samePhys || sameHost) {
      await adbDisconnect(d.serial);
      log.push(`disconnected stale ${d.serial} (${d.state})`);
    }
  }
}

export interface EnsureResult {
  serial: string;
  device: DeviceInfo;
  log: string[];
}

function pick(selector: string | undefined, devices: DeviceInfo[], aliases: AliasMap): DeviceInfo | undefined {
  return resolveDevice(selector, devices.filter(online), aliases) as DeviceInfo | undefined;
}

/** A wireless transport can stay in "device" state after the phone changed port; probe it (twice before giving up). */
async function isResponsive(d: DeviceInfo): Promise<boolean> {
  if (!isAddressSerial(d.serial) && !isMdnsSerial(d.serial)) return true;
  for (let i = 0; i < 2; i++) {
    try {
      const r = await runAdb(["shell", "echo", "ok"], { serial: d.serial, timeoutMs: 8_000 });
      if (r.stdout.trim() === "ok") return true;
    } catch {
      // retry once
    }
  }
  return false;
}

/** Return the selected online device after verifying it responds; drops dead wireless transports. */
async function pickLive(selector: string | undefined, devices: DeviceInfo[], aliases: AliasMap, log: string[]) {
  const hit = pick(selector, devices, aliases);
  if (!hit) return undefined;
  if (await isResponsive(hit)) return hit;
  await adbDisconnect(hit.serial);
  log.push(`dropped unresponsive ${hit.serial}`);
  return undefined;
}

/** Remembered devices (model + last ip:port) as candidates, so "S21" resolves while offline. */
function knownCandidates(): DeviceInfo[] {
  return Object.entries(loadKnownDevices())
    .filter(([, k]) => k.lastAddress)
    .map(([phys, k]) => ({
      serial: "",
      physicalSerial: phys,
      address: k.lastAddress,
      model: k.model,
      marketName: k.marketName || undefined,
      state: "known",
    }));
}

/** Transports belonging to any of `targets` (by ip:port or physical serial). */
const isTargetOf = (targets: DeviceInfo[]) => (d: DeviceInfo) =>
  targets.some(
    (t) => (!!t.address && (d.serial === t.address || d.address === t.address)) || (!!t.physicalSerial && d.physicalSerial === t.physicalSerial),
  );

/** Serializes ensureConnected: parallel tool calls must not disconnect each other's devices or double-connect. */
let connectLock: Promise<unknown> = Promise.resolve();

/**
 * Make sure the selected device is connected and return its transport serial.
 * On-demand: lists devices; if the target is not online, tries its last known ip:port,
 * then discovers it via mDNS and runs `adb connect`.
 */
export function ensureConnected(selector?: string): Promise<EnsureResult> {
  const addr = selector ? splitHostPort(selector.trim()) : undefined;
  if (addr && !isLocalAddress(addr.host) && !process.env.ADB_AUTOLINK_ALLOW_PUBLIC) {
    return Promise.reject(new DeviceSelectionError(t("connect.publicAddress", addr.host)));
  }
  const run = connectLock.then(() => ensureConnectedUnlocked(selector));
  connectLock = run.catch(() => undefined);
  return run;
}

/** Ask the app, through this adb transport, to prove it holds this PC's key. */
export async function proveOverAdb(serial: string): Promise<boolean> {
  const challenge = randomBytes(16).toString("hex");
  const r = await runAdb(["shell", proveCommand(challenge)], { serial, timeoutMs: 10_000, allowFailure: true }).catch(() => undefined);
  const want = mac(wakeKey(), "adb", challenge);
  return !!r && parseProofs(r.stdout).some((p) => sameMac(p, want));
}

/** Wireless transports whose phone proved itself to this server process. */
const provenTransports = new Set<string>();

/**
 * adb accepts whatever answers on an address and takes its word for the serial, so a stranger on the Wi-Fi
 * could pose as a remembered phone and receive everything typed or installed. A phone whose app once
 * proved it holds this PC's key must prove it again here, through the adb connection itself. USB is exempt.
 */
async function isGenuine(d: DeviceInfo, selector: string | undefined): Promise<boolean> {
  if (!isAddressSerial(d.serial) && !isMdnsSerial(d.serial)) return true;
  const id = `${d.serial}#${d.entry?.transportId ?? ""}`;
  if (provenTransports.has(id)) return true;
  const known = loadKnownDevices();
  const named = selector && !splitHostPort(selector.trim()) ? matchSelector(selector, knownCandidates(), loadAliases()) : [];
  const claimed = named.filter((c) => known[c.physicalSerial!]?.provesKey);
  const phys = d.physicalSerial;
  if (claimed.length && !claimed.some((c) => c.physicalSerial === phys)) return false;
  const required = claimed.length > 0 || (!!phys && !!known[phys]?.provesKey) || Object.values(known).some((k) => k.provesKey && !!d.address && k.lastAddress === d.address);
  if (!required) return true;
  const ok = await proveOverAdb(d.serial);
  if (ok) provenTransports.add(id);
  return ok;
}

async function ensureConnectedUnlocked(selector?: string): Promise<EnsureResult> {
  const first = await connectTarget(selector);
  if (await isGenuine(first.device, selector)) return remembered(first);
  // Drop the impostor, and with it the address it may have planted, then look for the real phone.
  const drop = async (r: EnsureResult) => {
    await adbDisconnect(r.device.serial);
    addressSerialCache.delete(r.device.serial);
    if (r.device.physicalSerial) forgetAddress(r.device.physicalSerial);
    for (const c of knownCandidates()) if (c.address === r.device.address) forgetAddress(c.physicalSerial!);
  };
  await drop(first);
  const notProven = new DeviceSelectionError(t("connect.notProven", selector ?? first.device.serial));
  const second = await connectTarget(selector).catch(() => undefined);
  if (!second) throw notProven;
  if (await isGenuine(second.device, selector)) return remembered(second);
  await drop(second);
  throw notProven;
}

/**
 * Note the Wi-Fi MAC at the address the phone is connected through, once per address, so a later search can
 * tell that DHCP gave that address to another device (see connectViaBeacon).
 */
async function remembered(r: EnsureResult): Promise<EnsureResult> {
  const phys = r.device.physicalSerial;
  const host = r.device.address ? splitHostPort(r.device.address)?.host : undefined;
  const k = phys ? loadKnownDevices()[phys] : undefined;
  if (phys && host && k && k.lastAddress === r.device.address && !k.lastMac) {
    const lastMac = await neighborMac(host);
    if (lastMac) rememberDevice(phys, { lastMac });
  }
  return r;
}

async function connectTarget(selector?: string): Promise<EnsureResult> {
  const log: string[] = [];
  const aliases = loadAliases();
  let devices = await listAdbDevices();
  let hit = await pickLive(selector, devices, aliases, log);
  if (hit) return { serial: hit.serial, device: hit, log };
  if (log.length) devices = await listAdbDevices();

  // Fast path: last known ip:port of the selected (or only remembered) device.
  if (!selector || !splitHostPort(selector.trim())) {
    const known = knownCandidates();
    const targets = selector ? matchSelector(selector, known, aliases) : known.length === 1 ? known : [];
    if (targets.length === 1 && targets[0]!.address) {
      const addr = targets[0]!.address;
      const r = await adbConnect(addr, 3_000);
      log.push(`adb connect ${addr} (last known): ${r.message}`);
      if (r.ok) {
        devices = await waitForOnline(() => pick(selector, devices, aliases), (d) => (devices = d), isTargetOf(targets as DeviceInfo[]));
        hit = await pickLive(selector, devices, aliases, log);
        if (hit) return { serial: hit.serial, device: hit, log };
      }
    }
  }

  // Direct ip:port selector: just try it.
  if (selector && splitHostPort(selector.trim())) {
    const addr = selector.trim();
    const r = await adbConnect(addr);
    log.push(`adb connect ${addr}: ${r.message}`);
    devices = await waitForOnline(() => pick(selector, devices, aliases), (d) => (devices = d), isTargetOf([{ serial: "", address: addr, state: "" }]));
    hit = pick(selector, devices, aliases);
    if (hit) return { serial: hit.serial, device: hit, log };
  }

  // Port beacon: ask the companion app for its current port. Unicast TCP, so it works where mDNS is blocked.
  const beacon = await connectViaBeacon(selector, devices, aliases, log);
  if (beacon.hit) return { serial: beacon.hit.serial, device: beacon.hit, log };

  const backoff = [0, 700, 1500, 2500];
  const attempted = new Set<string>();
  let lastDiscovered: DeviceInfo[] = [];
  for (const delay of backoff) {
    if (delay) await sleep(delay);
    // adb's own mDNS auto-connect may have brought the device up meanwhile.
    devices = await listAdbDevices();
    hit = pick(selector, devices, aliases);
    if (hit) return { serial: hit.serial, device: hit, log };
    const discovered = await discoverMdns();
    lastDiscovered = discovered;
    if (discovered.length === 0) continue;

    const onlinePhys = new Set(devices.filter(online).map((d) => d.physicalSerial).filter(Boolean));
    const notOnline = discovered.filter((d) => !d.physicalSerial || !onlinePhys.has(d.physicalSerial));
    const plan = planConnect(selector, notOnline, loadKnownDevices(), aliases);
    const targets = plan.connect.filter((t) => !attempted.has(t.address!));
    if (targets.length === 0) continue;

    for (const t of targets) {
      attempted.add(t.address!);
      await cleanupStale(devices, t, log);
      const r = await adbConnect(t.address!);
      log.push(`adb connect ${t.address}${t.physicalSerial ? ` (${t.physicalSerial})` : ""}: ${r.message}`);
      if (r.ok && t.physicalSerial) rememberDevice(t.physicalSerial, { lastAddress: t.address });
    }
    // When bootstrapping, wait for every target to settle so non-matching ones can be dropped below.
    const check = plan.bootstrap ? () => undefined : () => pick(selector, devices, aliases);
    devices = await waitForOnline(check, (d) => (devices = d), isTargetOf(targets));
    if (plan.bootstrap && selector) {
      // Models are now remembered (listAdbDevices); drop bootstrap connections that are not the requested device.
      const extra = devices.filter((d) => online(d) && isTargetOf(targets)(d) && !matchSelector(selector, [d], aliases).length);
      for (const d of extra) log.push(`disconnected non-matching ${d.serial}${d.model ? ` (${d.model})` : ""}: ${await adbDisconnect(d.serial)}`);
      if (extra.length) devices = await listAdbDevices();
    }
    hit = pick(selector, devices, aliases);
    if (hit) return { serial: hit.serial, device: hit, log };
  }

  const onlineNow = uniquePhysical(devices.filter(online));
  const parts: string[] = [];
  if (selector) {
    parts.push(t("connect.notConnected", selector));
  } else {
    parts.push(t("connect.noOnline"));
  }
  if (onlineNow.length) parts.push(`${t("connect.onlineDevices")}\n${onlineNow.map((d) => `  - ${describeCandidate(d, aliases)}`).join("\n")}`);
  if (lastDiscovered.length)
    parts.push(`${t("connect.discovered")}\n${lastDiscovered.map((d) => `  - ${d.mdns?.instance} ${d.address}`).join("\n")}`);
  if (log.length) parts.push(`${t("connect.attempts")}\n${log.map((l) => `  - ${l}`).join("\n")}`);
  if (beacon.off.length) parts.push(t("beacon.adbOff", beacon.off.map((r) => `${r.serial} (${r.host})`).join(", ")));
  if (beacon.refused.length) parts.push(t("beacon.notPaired", beacon.refused.map((r) => `${r.serial} (${r.host})`).join(", ")));
  for (const r of beacon.portUnknown) parts.push(t("beacon.portUnknown", `${r.serial} (${r.host})`, r.host));
  if (beacon.silent.length) parts.push(t("beacon.noApp", beacon.silent.join(", ")));
  if (beacon.moved.length) parts.push(t("beacon.moved", beacon.moved.join(", ")));
  const unauthorized = devices.filter((d) => d.state === "unauthorized");
  if (unauthorized.length) parts.push(t("connect.unauthorized", unauthorized.map((d) => d.serial).join(", ")));
  // The phone was found and only its port is missing: Wi-Fi, pairing and firewall checks would mislead.
  if (!beacon.portUnknown.length && !beacon.silent.length) parts.push(troubleshootingHint());
  throw new DeviceSelectionError(parts.join("\n\n"));
}

/**
 * Ask remembered phones' companion apps for their current connect port: first at their last known IP,
 * then across this PC's private /24 subnets (DHCP may have moved them). Only replies that prove they come
 * from a phone holding this PC's key are believed, and only such a phone is asked to turn Wireless debugging
 * on. `off` lists phones that stayed off, which usually means the "Always allow on this network" prompt is
 * waiting. `refused` lists phones that are on with a confirmed port yet rejected adb:
 * the app checks that port speaks adb, so what is left is the phone no longer trusting this PC's key.
 */
async function connectViaBeacon(
  selector: string | undefined,
  devices: DeviceInfo[],
  aliases: AliasMap,
  log: string[],
): Promise<{ hit?: DeviceInfo; off: BeaconReply[]; refused: BeaconReply[]; portUnknown: BeaconReply[]; silent: string[]; moved: string[] }> {
  const off: BeaconReply[] = [];
  const refused: BeaconReply[] = [];
  const portUnknown: BeaconReply[] = [];
  const silent: string[] = [];
  const moved: string[] = [];
  if (selector && splitHostPort(selector.trim())) return { off, refused, portUnknown, silent, moved };
  const known = knownCandidates();
  const targets = (selector ? matchSelector(selector, known, aliases) : known) as DeviceInfo[];
  const onlinePhys = new Set(devices.filter(online).map((d) => d.physicalSerial));
  const wanted = new Set(targets.map((t) => t.physicalSerial).filter((s): s is string => !!s && !onlinePhys.has(s)));
  if (wanted.size === 0) return { off, refused, portUnknown, silent, moved };

  const key = wakeKey();
  const lastHosts = [...new Set(targets.map((t) => (t.address ? splitHostPort(t.address)?.host : undefined)).filter((h): h is string => !!h))];
  const ask = async (hosts: string[], scan: boolean) => {
    const replies = scan ? await scanBeacons(hosts, key) : await Promise.all(hosts.map((h) => beaconSession(h, key, "status")));
    return replies.filter((r): r is BeaconReply => !!r && wanted.has(r.serial));
  };
  let mine = await ask(lastHosts, false);
  if (mine.length === 0) {
    // An app older than v0.6.1 cannot prove anything: ask it only where it was last seen, unless the phone
    // has already moved on to the current protocol, in which case this reply could only be an impostor.
    const known = loadKnownDevices();
    const legacy = targets.filter((t) => t.address && !known[t.physicalSerial!]?.provesKey);
    const token = legacy.length ? beaconToken() : "";
    const replies = await Promise.all(legacy.map((t) => queryLegacyBeacon(splitHostPort(t.address!)!.host, token)));
    mine = replies.filter((r): r is BeaconReply => !!r && legacy.some((t) => t.physicalSerial === r.serial));
  }
  if (mine.length === 0) {
    const hosts = subnetHosts().filter((h) => !lastHosts.includes(h));
    mine = await ask(hosts, true);
    log.push(`beacon: scanned ${hosts.length} hosts on the local subnets, ${mine.length} remembered phone(s) answered`);
  }
  if (mine.length === 0 && lastHosts.length) {
    // The phone is on the network but its app is silent: right after a reboot the app may not have started
    // yet (it waits for the first unlock if starting at boot is off, and before v0.6.3 always did). Give it a minute.
    const answering = (await Promise.all(lastHosts.map(async (h) => ((await pings(h)) ? h : undefined)))).filter((h): h is string => !!h);
    // DHCP may have handed the phone's old address to another device: that one answers ping, not the phone.
    const alive: string[] = [];
    for (const h of answering) {
      const now = await neighborMac(h);
      const was = targets.filter((t) => t.address && splitHostPort(t.address)?.host === h).map((t) => loadKnownDevices()[t.physicalSerial!]?.lastMac);
      if (now && was.length && was.every((m) => m && m !== now)) {
        log.push(`beacon: ${h} answers ping, but its MAC changed since the phone was there: another device has that address now`);
        moved.push(h);
      } else alive.push(h);
    }
    if (alive.length) {
      log.push(`beacon: ${alive.join(", ")} answers ping but not the app; waiting up to ${APP_WAIT_MS / 1000} s for it to start`);
      for (const end = Date.now() + APP_WAIT_MS; mine.length === 0 && Date.now() < end; ) {
        await sleep(5_000);
        mine = await ask(alive, false);
      }
      log.push(`beacon: ${mine.length ? "the app answered" : "the app never answered"}`);
      if (mine.length === 0) silent.push(...alive);
    }
  }
  for (const r of mine) if (r.verified) rememberDevice(r.serial, { provesKey: true });
  const woken = new Set<string>();
  for (const r of wakeTargets(mine, selector)) {
    const accepted = await beaconSession(r.host, key, "wake");
    log.push(`beacon ${r.host}: asked ${r.serial} to turn Wireless debugging on: ${accepted ? "accepted" : "refused"}`);
    if (accepted) woken.add(r.serial);
  }
  // Wireless debugging just came back on: the app needs a few seconds to confirm its new port.
  const waiting = (r: BeaconReply) => (r.adbOn ? !r.port : woken.has(r.serial));
  for (let i = 0; i < (woken.size ? 10 : 4) && mine.some(waiting); i++) {
    await sleep(1_500);
    mine = await ask([...new Set(mine.map((r) => r.host))], false);
  }

  const connected: DeviceInfo[] = [];
  for (const r of mine) {
    if (!r.adbOn) {
      log.push(`beacon ${r.host}: ${r.serial} answered, Wireless debugging OFF`);
      off.push(r);
      continue;
    }
    if (!r.port) {
      // The phone that proved itself says Wireless debugging is on but could not find its port: look for it.
      log.push(`beacon ${r.host}: ${r.serial} answered, Wireless debugging on but port unknown`);
      const found = await connectByScan(r, devices, log);
      if (found.address) connected.push({ serial: "", physicalSerial: r.serial, address: found.address, state: "known" });
      else if (found.refused) refused.push(r);
      else portUnknown.push(r);
      continue;
    }
    const address = `${r.host}:${r.port}`;
    const target: DeviceInfo = { serial: "", physicalSerial: r.serial, address, state: "known" };
    await cleanupStale(devices, target, log);
    const c = await adbConnect(address);
    log.push(`adb connect ${address} (beacon, ${r.serial}): ${c.message}`);
    if (c.ok) {
      rememberDevice(r.serial, { lastAddress: address });
      connected.push(target);
    } else if (isClosedPort(c.message)) {
      // Nothing listens there: the app handed out a port adbd has left (apps before v0.6.3). Look for it.
      await adbDisconnect(address);
      const found = await connectByScan(r, devices, log);
      if (found.address) connected.push({ serial: "", physicalSerial: r.serial, address: found.address, state: "known" });
      else if (found.refused) refused.push(r);
      else portUnknown.push(r);
    } else refused.push(r);
  }
  if (connected.length === 0) return { off, refused, portUnknown, silent, moved };
  let current = devices;
  current = await waitForOnline(() => pick(selector, current, aliases), (d) => (current = d), isTargetOf(connected));
  return { hit: await pickLive(selector, current, aliases, log), off, refused, portUnknown, silent, moved };
}

const APP_WAIT_MS = 60_000;

/** adb connect failed because nothing listens on that port, as opposed to adbd rejecting this PC. */
export const isClosedPort = (message: string): boolean => /cannot connect|refused|10061|10060|timed out/i.test(message);

/** One ICMP echo through the system ping (Windows prints a reply line even for "unreachable", so check TTL). */
function pings(host: string): Promise<boolean> {
  const args = process.platform === "win32" ? ["-n", "1", "-w", "1500", host] : ["-c", "1", "-W", process.platform === "darwin" ? "1500" : "2", host];
  return new Promise((resolve) =>
    execFile("ping", args, { timeout: 5_000, windowsHide: true }, (e, out) => resolve(!e && /ttl=/i.test(String(out)))),
  );
}

/** ro.serialno through a fresh transport, retried while it settles; undefined if it never answers. */
async function serialOf(address: string): Promise<string | undefined> {
  for (let i = 0; i < 4; i++) {
    const r = await runAdb(["shell", "getprop", "ro.serialno"], { serial: address, timeoutMs: 5_000, allowFailure: true }).catch(() => undefined);
    const s = r?.code === 0 ? r.stdout.trim() : "";
    if (s) return s;
    await sleep(500);
  }
  return undefined;
}

/**
 * Scan the phone for its Wireless debugging port and connect to it. Only ports that answer the adb
 * handshake are tried, a connection is kept only if the phone behind it reports the serial the beacon
 * proved, and every address that did not work is disconnected so no offline entry is left behind.
 */
async function connectByScan(r: BeaconReply, devices: DeviceInfo[], log: string[]): Promise<{ address?: string; refused?: boolean }> {
  const started = Date.now();
  const ports = await findAdbPorts(r.host);
  log.push(`scanned ${r.host} for Wireless debugging: ${ports.length ? `adb answers on ${ports.join(", ")}` : "no adb port"} (${Math.round((Date.now() - started) / 1000)} s)`);
  let refusedAny = false;
  for (const port of ports) {
    const address = `${r.host}:${port}`;
    await cleanupStale(devices, { serial: "", physicalSerial: r.serial, address, state: "known" }, log);
    const c = await adbConnect(address);
    log.push(`adb connect ${address} (scan, ${r.serial}): ${c.message}`);
    if (!c.ok) {
      refusedAny = true;
      await adbDisconnect(address);
      continue;
    }
    const serial = await serialOf(address);
    if (serial !== r.serial) {
      log.push(`disconnected ${address}: it reports ${serial ? `serial ${serial}` : "no serial"}, not ${r.serial}`);
      await adbDisconnect(address);
      continue;
    }
    addressSerialCache.set(address, serial);
    rememberDevice(r.serial, { lastAddress: address });
    return { address };
  }
  return { refused: refusedAny };
}

/** Poll `adb devices` briefly until the predicate selects a device (connect can take a moment to settle). */
async function waitForOnline(
  check: () => DeviceInfo | undefined,
  update: (d: DeviceInfo[]) => void,
  isTarget: (d: DeviceInfo) => boolean,
): Promise<DeviceInfo[]> {
  let devices: DeviceInfo[] = [];
  for (let i = 0; i < 5; i++) {
    devices = await listAdbDevices();
    update(devices);
    let ok = false;
    try {
      ok = !!check();
    } catch {
      ok = true; // ambiguity is a final answer, let the caller throw it
    }
    const pending = (d: DeviceInfo) => isTarget(d) && (d.state === "connecting" || d.state === "authorizing" || d.state === "offline");
    if (ok || !devices.some(pending)) break;
    await sleep(400);
  }
  return devices;
}

/** Snapshot for list_devices / CLI: adb transports plus discovered-but-not-connected phones. */
export interface SavedPhone {
  serial: string;
  aliases: string[];
  model?: string;
  marketName?: string;
  lastAddress?: string;
  lastSeen?: string;
  online: boolean;
  report?: string;
}

/** Every phone this PC remembers, most recently seen first, with its aliases and latest check report. */
export function savedPhones(adb: DeviceInfo[], aliases: AliasMap, iosOnline: Set<string> = new Set()): SavedPhone[] {
  const onlinePhys = new Set<string | undefined>([...adb.filter(online).map((d) => d.physicalSerial), ...iosOnline]);
  return Object.entries(loadKnownDevices())
    .map(([serial, k]) => ({
      serial,
      aliases: Object.entries(aliases)
        .filter(([, s]) => s === serial)
        .map(([a]) => a),
      model: k.model,
      marketName: k.marketName || undefined,
      lastAddress: k.lastAddress,
      lastSeen: k.lastSeen,
      online: onlinePhys.has(serial),
      report: latestReport(serial),
    }))
    .sort((a, b) => (b.lastSeen ?? "").localeCompare(a.lastSeen ?? ""));
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const shortTime = (iso: string | undefined) => {
  const d = iso ? new Date(iso) : undefined;
  return d && !Number.isNaN(d.getTime()) ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : "-";
};

/** Markdown table of saved phones (aliases are what the "device" parameter of every tool accepts). */
export function formatSavedPhones(list: SavedPhone[]): string {
  if (list.length === 0) return `${t("saved.title", 0)}\n${t("saved.none")}`;
  const rows = list.map((p) => {
    const market = displayName(p.model, p.marketName);
    const model = p.model ? (market ? `${market} (${normalizeModelCode(p.model)})` : p.model) : "-";
    const alias = p.aliases.length ? p.aliases.map((a) => `\`${a}\``).join(", ") : "-";
    const now = t(p.online ? "saved.online" : "saved.offline");
    return `| ${alias} | ${model} | ${p.serial} | ${p.lastAddress ?? "-"} | ${shortTime(p.lastSeen)} | ${now} |`;
  });
  const lines = [t("saved.title", list.length), "", t("saved.header"), "|---|---|---|---|---|---|", ...rows];
  const reports = list.filter((p) => p.report);
  if (reports.length) {
    lines.push("", t("saved.reports"), ...reports.map((p) => `  - ${p.aliases[0] ?? p.serial}: ${p.report}`));
  }
  return lines.join("\n");
}

export interface Snapshot {
  adb: DeviceInfo[];
  discovered: DeviceInfo[];
  /** iPhones paired with this Mac (always empty elsewhere). */
  ios: IosDevice[];
  aliases: AliasMap;
}

export async function snapshot(): Promise<Snapshot> {
  const [adb, mdns, ios] = await Promise.all([listAdbDevices(), discoverMdns(), listIosDevices()]);
  for (const d of ios) {
    if (d.productType) rememberDevice(d.udid, { model: d.productType, marketName: d.marketingName ?? "", platform: "ios" });
  }
  const connected = new Set(adb.filter(online).flatMap((d) => [d.physicalSerial, d.address].filter(Boolean)));
  const discovered = mdns.filter((m) => !(m.physicalSerial && connected.has(m.physicalSerial)) && !connected.has(m.address));
  // Phones remembered before auto aliases existed get theirs now, oldest first so numbering follows age.
  const known = Object.entries(loadKnownDevices()).sort(([, a], [, b]) => (a.lastSeen ?? "").localeCompare(b.lastSeen ?? ""));
  for (const [serial] of known) ensureAutoAlias(serial);
  return { adb, discovered, ios, aliases: loadAliases() };
}

export function formatSnapshot(s: Snapshot): string {
  const lines: string[] = [];
  const on = s.adb.filter(online);
  const other = s.adb.filter((d) => !online(d));
  lines.push(t("snapshot.online", on.length));
  lines.push(...(on.length ? on.map((d) => `  - ${describeCandidate(d, s.aliases)}`) : [`  ${t("snapshot.none")}`]));
  if (other.length) {
    lines.push(t("snapshot.notReady", other.length));
    lines.push(...other.map((d) => `  - ${describeCandidate(d, s.aliases)}`));
  }
  lines.push(t("snapshot.discovered", s.discovered.length));
  lines.push(
    ...(s.discovered.length
      ? s.discovered.map((d) => `  - ${describeCandidate({ ...d, serial: d.address ?? "" }, s.aliases)} instance=${d.mdns?.instance}`)
      : [`  ${t("snapshot.none")}`]),
  );
  if (IS_MAC) {
    lines.push(t("snapshot.ios", s.ios.length));
    lines.push(
      ...(s.ios.length
        ? s.ios.map((d) => {
            const alias = Object.entries(s.aliases).find(([, v]) => v === d.udid)?.[0];
            const where = isAvailable(d) ? (d.transport?.toLowerCase() === "wired" ? "USB" : "Wi-Fi") : "offline";
            return `  - ${d.marketingName ?? d.productType ?? "iPhone"} "${d.name ?? ""}" iOS ${d.osVersion ?? "?"}${alias ? ` alias=${alias}` : ""} udid=${d.udid} [${where}]`;
          })
        : [`  ${t("snapshot.none")}`]),
    );
  }
  const iosOnline = new Set(s.ios.filter(isAvailable).map((d) => d.udid));
  lines.push("", formatSavedPhones(savedPhones(s.adb, s.aliases, iosOnline)));
  return lines.join("\n");
}
