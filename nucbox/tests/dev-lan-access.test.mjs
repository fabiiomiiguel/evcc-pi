// dev-lan-access.sh against stub lxc, ip and devbox, a temporary HOME and a temporary dev checkout: the nft filter it
// sends into `dev` admits the box's own address and the Raspberry Pi's on 22/80/443 of eth0 and drops everyone else.
// Run: node --test nucbox/tests/dev-lan-access.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../dev-lan-access.sh", import.meta.url));

// keeps what the script would run as root in the container, and runs none of it
const LXC = `#!/usr/bin/env bash
case "$*" in
  "exec dev -- ip -4 -o addr show eth0") echo "2: eth0    inet 192.168.68.55/22 scope global eth0" ;;
  "exec dev --env BOX_IP="*) echo "\${4#BOX_IP=}" >"$STUB_STATE/box-ip"; cat >"$STUB_STATE/guest.sh" ;;
  "exec dev -- sudo "*) cat >/dev/null ;;
esac
`;
const IP = `#!/bin/sh
echo "3: br0    inet 192.168.68.53/22 scope global br0"
`;

test("the filter admits only the box's own address and the Pi's on 22, 80 and 443 of eth0, then drops the rest", () => {
  const home = mkdtempSync(join(tmpdir(), "dla-"));
  try {
    const bin = join(home, "bin");
    const repo = join(home, "projects/dogchef/dev");
    for (const d of [bin, repo, join(home, ".ssh")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(home, ".ssh/id_ed25519.pub"), "ssh-ed25519 AAAAstub box\n");
    for (const [name, body] of [["lxc", LXC], ["ip", IP], ["devbox", "#!/bin/sh\n"]]) writeFileSync(join(bin, name), body, { mode: 0o755 });
    // nothing inherited: the owner's PROJECTS_DIR, DEV_REPO and git settings stay out
    const env = { HOME: home, DEV_REPO: repo, STUB_STATE: home, PATH: `${bin}:/usr/bin:/bin` };
    assert.equal(spawnSync("git", ["-C", repo, "init", "-q"], { env }).status, 0);

    const r = spawnSync("bash", [script], { encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);

    // the filter is a heredoc of the guest script: expand it as the container's bash would
    const guest = readFileSync(join(home, "guest.sh"), "utf8");
    const heredoc = guest.match(/^cat >\/etc\/nftables-dev-lan\.nft <<EOF\n([\s\S]*?\n)EOF$/m);
    assert.ok(heredoc, "no filter in the guest script");
    const BOX_IP = readFileSync(join(home, "box-ip"), "utf8").trim();
    const filter = spawnSync("bash", [], { encoding: "utf8", env: { ...env, BOX_IP }, input: `cat <<EOF\n${heredoc[1]}EOF\n` }).stdout;

    const chain = filter.match(/chain prerouting \{\n([\s\S]*?)\n {2}\}/);
    assert.ok(chain, filter);
    assert.deepEqual(chain[1].split("\n").map((line) => line.trim()), [
      "type filter hook prerouting priority -150; policy accept;",
      'iifname "eth0" tcp dport { 22, 80, 443 } ip saddr { 192.168.68.53, 192.168.68.50 } counter accept',
      'iifname "eth0" tcp dport { 22, 80, 443 } counter drop',
    ]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
