import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  dockerConfigVersion,
  generatesEtcdMember,
  isShim,
  parseVersionOutput,
  resolveTalosctl,
} from "../src/talosctl.js";

describe("resolveTalosctl", () => {
  it("honours an explicit override without probing anything", async () => {
    assert.equal(await resolveTalosctl("/opt/talos/talosctl"), "/opt/talos/talosctl");
  });
});

// A version manager must never be a requirement: a plain binary on PATH is the
// normal case, and only a shim needs unwrapping.
describe("isShim", () => {
  it("treats an ordinary PATH binary as final", () => {
    for (const binary of ["/usr/local/bin/talosctl", "/usr/bin/talosctl", "/opt/bin/talosctl"]) {
      assert.equal(isShim(binary), false, binary);
    }
  });

  it("recognises version-manager shims", () => {
    for (const binary of [
      "/home/runner/.local/share/mise/shims/talosctl",
      "/home/runner/.asdf/shims/talosctl",
    ]) {
      assert.equal(isShim(binary), true, binary);
    }
  });

  it('does not treat a path merely containing "shims" as a shim', () => {
    assert.equal(isShim("/opt/shimsurvey/bin/talosctl"), false);
  });
});

// Real `talosctl version --client` output is a block of tab-indented fields, some of
// which are routinely blank (Built: is empty on the released 1.13.6 binary). A regex
// that spans newlines reads the next field's name as this field's value.
describe("parseVersionOutput", () => {
  const released = "Client:\n\tTag:         v1.13.6\n\tSHA:         04318854\n\tBuilt:       \n";

  it("reads the tag from real output", () => {
    assert.equal(parseVersionOutput(released), "v1.13.6");
  });

  it("returns nothing for an empty tag rather than the next field's name", () => {
    const noLdflags = "Client:\n\tTag:\n\tSHA:         04318854\n\tGo version:  go1.26.5\n";
    assert.equal(parseVersionOutput(noLdflags), undefined);
  });

  it("returns nothing when there is no Tag field at all", () => {
    assert.equal(parseVersionOutput(""), undefined);
    assert.equal(parseVersionOutput("Client:\n\tSHA: 04318854\n"), undefined);
  });
});

describe("dockerConfigVersion", () => {
  it("takes the version from the image tag", () => {
    assert.equal(dockerConfigVersion("ghcr.io/siderolabs/talos:v1.14.0", "v1.15.0"), "v1.14.0");
    assert.equal(dockerConfigVersion("localhost:5000/talos:v1.15.0", "v1.14.9"), "v1.15.0");
  });

  it("falls back to talosctl's version, as talosctl does, when the tag is not one", () => {
    for (const image of [
      undefined,
      "ghcr.io/siderolabs/talos",
      "localhost:5000/talos",
      "ghcr.io/siderolabs/talos:latest",
      "ghcr.io/siderolabs/talos:v1.14.0@sha256:0123abcd",
    ]) {
      assert.equal(dockerConfigVersion(image, "v1.15.0"), "v1.15.0", String(image));
    }
  });
});

describe("generatesEtcdMember", () => {
  it("needs both talosctl and the target to be 1.15 or newer", () => {
    for (const [client, target, expected] of [
      ["v1.15.0", "v1.15.0", true],
      ["v1.16.0", "v1.15.0-beta.1", true],
      ["v1.15.0", "v1.14.9", false],
      ["v1.14.9", "v1.15.0", false],
      ["v1.14.9", "v1.14.9", false],
      ["v1.15.0", "v1.14.custom", false],
      ["v1.15.0", "1.15", true],
    ]) {
      assert.equal(generatesEtcdMember(client, target), expected, `${client} -> ${target}`);
    }
  });

  it("treats an unreadable version as the latest", () => {
    assert.equal(generatesEtcdMember(undefined, undefined), true);
    assert.equal(generatesEtcdMember("devel", "v1.15.0"), true);
    assert.equal(generatesEtcdMember(undefined, "v1.14.9"), false);
  });
});
