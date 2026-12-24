import path from "node:path";
import { which } from "@actions/io";

import { tryExec } from "./exec.js";

/**
 * A version manager's shim rather than a real binary. A shim is an absolute path,
 * so it survives sudo's PATH reset, but it re-execs through the manager, which
 * needs environment that sudo strips.
 */
export const isShim = (binary) => path.dirname(binary).split(path.sep).includes("shims");

/** Ask a version manager for the binary its shim points at. */
async function unwrapShim(manager) {
  const { exitCode, stdout } = await tryExec(manager, ["which", "talosctl"]);

  return exitCode === 0 && stdout.trim() ? stdout.trim() : undefined;
}

/**
 * Absolute path to the talosctl binary.
 *
 * PATH is the source of truth: any of the usual ways of installing talosctl leaves
 * it there, and this action does not care which was used. The version-manager step
 * is a fallback for shims only, never a requirement.
 */
export async function resolveTalosctl(override) {
  if (override) return override;

  const found = await which("talosctl", false);

  if (found && isShim(found)) {
    for (const manager of ["mise", "asdf"]) {
      const real = await unwrapShim(manager);
      if (real) return real;
    }
  }

  if (found) return found;

  throw new Error(
    "could not find talosctl on PATH. Install it before this action, or set the `talosctl` " +
      "input to an absolute path.",
  );
}

/**
 * The version talosctl would default `--talos-version` to, which is its own build
 * tag. Needed when a spec omits the version but the profile still has to pin an
 * install image to the matching Talos release.
 */
/**
 * The Tag field out of `talosctl version --client` output.
 *
 * Not \s*, which spans newlines: a talosctl built without version ldflags prints an
 * empty Tag, and \s* would then capture the next line's first token ("SHA:") and pin
 * an install image to it.
 */
export function parseVersionOutput(stdout) {
  return stdout.match(/Tag:[^\S\n]*(\S+)/)?.[1];
}

async function defaultTalosVersion(binary) {
  const { exitCode, stdout } = await tryExec(binary, ["version", "--client"]);
  if (exitCode !== 0) return undefined;

  return parseVersionOutput(stdout);
}

// This action targets Talos 1.14: the ephemeral profile is written as the typed
// config documents (KubeletConfig, KubeAuditPolicyConfig) that 1.14-contract
// configs generate, and a pre-1.14 node rejects those kinds as unknown. Repos on
// older Talos should pin an older action release rather than upgrade.
export const MINIMUM_TALOS_VERSION = "1.14.0";

const parseVersion = (tag) =>
  (tag ?? "")
    .replace(/^v/, "")
    .split(/[.+-]/)
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10));

/** Whether `version` is at least `minimum`, both as dotted strings. */
export function meetsMinimum(version, minimum = MINIMUM_TALOS_VERSION) {
  const actual = parseVersion(version);

  // Unparseable, so there is nothing to compare; a dev build should not be blocked.
  if (actual.length < 2 || actual.some(Number.isNaN)) return true;

  const required = parseVersion(minimum);

  for (let i = 0; i < required.length; i += 1) {
    const a = actual[i] ?? 0;
    const r = required[i] ?? 0;
    if (a !== r) return a > r;
  }

  return true;
}

export async function assertUsableVersion(binary) {
  const version = await defaultTalosVersion(binary);

  // Could not read a version, so let the provisioner speak for itself rather than
  // blocking on a string this action failed to parse.
  if (!version) return undefined;

  if (!meetsMinimum(version)) {
    throw new Error(
      `talosctl ${version} is too old: this action targets Talos v${MINIMUM_TALOS_VERSION} and ` +
        "newer, whose configs use the typed multi-documents the ephemeral profile is written " +
        "as. Pin an older release of this action for older Talos.",
    );
  }

  return version;
}

/**
 * The same floor for the Talos version the nodes will run: the profile's typed
 * documents are unknown kinds to a pre-1.14 node, which rejects the whole config.
 * On qemu that version is spec.qemu.talos-version; on docker it is the container
 * image tag. Caught here as a clear error instead of ten minutes of handshake
 * failures against a node that rejected its config.
 */
export function assertSupportedTargetVersion(talosVersion, source = "spec.qemu.talos-version") {
  if (!meetsMinimum(talosVersion)) {
    throw new Error(
      `${source} ${talosVersion} is below v${MINIMUM_TALOS_VERSION}: this action targets ` +
        "Talos 1.14+, whose configs carry the typed documents the ephemeral profile emits. " +
        "Pin an older release of this action for older Talos.",
    );
  }
}

// `cluster create dev` reserves DHCP records at offsets 100 to 149 (cmd_dev.go and
// makers/qemu.go), counted from the CIDR's address as written, not from its network.
const LAST_RESERVED_OFFSET = 149;

/** talosctl's own error for this names neither the CIDR nor the size it needs. */
export function assertNetworkFits(cidr, clientVersion) {
  if (!cidr || !clientVersion || !meetsMinimum(clientVersion, "1.15.0")) return;

  const [address, prefix] = cidr.split("/");
  const size = 2 ** (32 - Number(prefix));
  const offset = address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0) % size;

  if (offset + LAST_RESERVED_OFFSET < size) return;

  throw new Error(
    `spec.network.cidr ${cidr} is too small: talosctl ${clientVersion} reserves the 100th to ` +
      `the 149th address after ${address}. Use a /24 or larger network, written from its first ` +
      "address, such as 10.5.0.0/24.",
  );
}

/** Only talosctl v1.14.1 and newer can give the first disk a driver other than virtio. */
export function assertPrimaryDiskDriver(disks, clientVersion) {
  const driver = disks?.[0]?.split(":")[0] ?? "virtio";
  if (driver === "virtio" || meetsMinimum(clientVersion, "1.14.1")) return;

  throw new Error(
    `spec.qemu.disks[0]: talosctl ${clientVersion} only supports virtio for the first disk. ` +
      `Use talosctl v1.14.1 or newer for '${driver}'.`,
  );
}

// ParseContractFromVersion in contract.go: major.minor only, so v1.14.custom is 1.14.
const CONTRACT_RE = /^v?\d+\.\d+(?=$|\.)/;

/**
 * Mirrors create_docker.go: only the text after the image's last ":" counts, so a
 * digest-pinned image generates configs for talosctl's own version, not the tag's.
 */
export function dockerConfigVersion(image, clientVersion) {
  const tag = (image ?? "").split(":").at(-1);

  return CONTRACT_RE.test(tag) ? tag : clientVersion;
}

const isTalos115 = (version) => meetsMinimum(CONTRACT_RE.exec(version ?? "")?.[0], "1.15");

/** Whether containerd on nodes of this version syncs each unpacked image layer to disk. */
export const syncsImageLayers = (configVersion) => isTalos115(configVersion);

/**
 * Whether talosctl generates EtcdMemberConfig rather than .cluster.etcd. A 1.14 binary
 * does not know the document even when it targets a 1.15 node.
 */
export function generatesEtcdMember(clientVersion, configVersion) {
  return [clientVersion, configVersion].every(isTalos115);
}
