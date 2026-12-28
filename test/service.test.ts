import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launchdPlistText, serviceFor, systemdUnitText, type ServiceContext } from "../src/service.ts";
import { makeRunner } from "./support.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "recall-service-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const ctx = (platform: NodeJS.Platform, runner = makeRunner()): ServiceContext => ({
  platform,
  home,
  uid: 501,
  username: "martin",
  execPath: "/opt/node/bin/node",
  script: "/opt/recall/dist/cli.js",
  configFile: "/home/martin/.config/recall-meet/config.env",
  runner,
});

describe("systemdUnitText", () => {
  it("uses absolute paths, restarts always and applies the hardening directives", () => {
    const unit = systemdUnitText(ctx("linux"));
    expect(unit).toContain("ExecStart=/opt/node/bin/node /opt/recall/dist/cli.js daemon\n");
    expect(unit).toContain("Environment=RECALL_MEET_CONFIG=/home/martin/.config/recall-meet/config.env\n");
    for (const line of [
      "Restart=always",
      "RestartSec=2",
      "UMask=0077",
      "NoNewPrivileges=yes",
      "RestrictSUIDSGID=yes",
      "LockPersonality=yes",
      "WantedBy=default.target",
    ]) {
      expect(unit).toContain(`${line}\n`);
    }
    expect(unit).not.toMatch(/ProtectSystem|ProtectHome|PrivateTmp/);
  });

  it("quotes paths with spaces and escapes percent signs", () => {
    const unit = systemdUnitText({ ...ctx("linux"), execPath: "/my apps/node", script: "/100%/cli.js" });
    expect(unit).toContain('ExecStart="/my apps/node" /100%%/cli.js daemon');
    expect(systemdUnitText({ ...ctx("linux"), execPath: "/a b/n%" })).toContain('"/a b/n%%"');
  });
});

describe("launchdPlistText", () => {
  it("declares the agent, keep-alive on failure, private umask and the log file", () => {
    const plist = launchdPlistText({ ...ctx("darwin"), execPath: "/opt/n&n/node" });
    expect(plist).toContain("<key>Label</key><string>dev.recallmeet.agent</string>");
    expect(plist).toContain(
      "<array><string>/opt/n&amp;n/node</string><string>/opt/recall/dist/cli.js</string><string>daemon</string></array>",
    );
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
    expect(plist).toContain("<key>Umask</key><integer>63</integer>");
    expect(plist).toContain(`<string>${join(home, "Library", "Logs", "recall-meet.log")}</string>`);
  });
});

describe("systemd service manager", () => {
  const unitFile = () => join(home, ".config", "systemd", "user", "recall-meet.service");

  it("writes the unit and enables it, enabling linger only when asked", async () => {
    const runner = makeRunner();
    const manager = serviceFor(ctx("linux", runner));
    await manager.install();
    expect(readFileSync(unitFile(), "utf8")).toBe(systemdUnitText(ctx("linux")));
    expect(statSync(unitFile()).mode & 0o777).toBe(0o600);
    expect(runner.calls).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now recall-meet.service",
    ]);
    runner.calls.length = 0;
    await manager.install({ linger: true });
    expect(runner.calls.at(-1)).toBe("loginctl enable-linger martin");
  });

  it("controls and removes the unit through the runner", async () => {
    const runner = makeRunner();
    const manager = serviceFor(ctx("linux", runner));
    await manager.install();
    runner.calls.length = 0;
    await manager.start();
    await manager.stop();
    await manager.restart();
    await manager.uninstall();
    expect(runner.calls).toEqual([
      "systemctl --user start recall-meet.service",
      "systemctl --user stop recall-meet.service",
      "systemctl --user restart recall-meet.service",
      "systemctl --user disable --now recall-meet.service",
      "systemctl --user daemon-reload",
    ]);
    expect(existsSync(unitFile())).toBe(false);
  });

  it("reports status and streams logs through journalctl", async () => {
    const runner = makeRunner((line) =>
      line.includes("is-active") ? { stdout: "active\n" } : line.includes("is-enabled") ? { stdout: "enabled\n" } : {},
    );
    const manager = serviceFor(ctx("linux", runner));
    expect(await manager.status()).toEqual({ installed: true, active: true, detail: "active, enabled" });
    await manager.logs(false);
    await manager.logs(true);
    expect(runner.calls.slice(-2)).toEqual([
      "stream journalctl --user -u recall-meet.service -n 200 --no-pager",
      "stream journalctl --user -u recall-meet.service -n 200 --no-pager -f",
    ]);
    const missing = makeRunner(() => ({ code: 4, stdout: "" }));
    expect(await serviceFor(ctx("linux", missing)).status()).toEqual({
      installed: false,
      active: false,
      detail: "unknown, not enabled",
    });
  });

  it("surfaces command failures with their output", async () => {
    const manager = serviceFor(
      ctx(
        "linux",
        makeRunner(() => ({ code: 1, stderr: "Failed to connect to bus" })),
      ),
    );
    await expect(manager.start()).rejects.toThrow(
      /systemctl --user start recall-meet.service failed: Failed to connect/,
    );
  });
});

describe("launchd service manager", () => {
  const plistFile = () => join(home, "Library", "LaunchAgents", "dev.recallmeet.agent.plist");

  it("writes the plist, bootstraps it and kickstarts the agent", async () => {
    const runner = makeRunner();
    await serviceFor(ctx("darwin", runner)).install();
    expect(readFileSync(plistFile(), "utf8")).toBe(launchdPlistText(ctx("darwin")));
    expect(runner.calls).toEqual([
      "launchctl bootout gui/501/dev.recallmeet.agent",
      `launchctl bootstrap gui/501 ${plistFile()}`,
      "launchctl kickstart -k gui/501/dev.recallmeet.agent",
    ]);
  });

  it("starts, restarts and stops, bootstrapping first when the agent is not loaded", async () => {
    const runner = makeRunner((line) => (line.startsWith("launchctl print") ? { code: 113 } : {}));
    const manager = serviceFor(ctx("darwin", runner));
    await manager.start();
    await manager.restart();
    await manager.stop();
    expect(runner.calls).toEqual([
      "launchctl print gui/501/dev.recallmeet.agent",
      `launchctl bootstrap gui/501 ${plistFile()}`,
      "launchctl kickstart gui/501/dev.recallmeet.agent",
      "launchctl print gui/501/dev.recallmeet.agent",
      `launchctl bootstrap gui/501 ${plistFile()}`,
      "launchctl kickstart -k gui/501/dev.recallmeet.agent",
      "launchctl bootout gui/501/dev.recallmeet.agent",
    ]);
    const loaded = makeRunner();
    await serviceFor(ctx("darwin", loaded)).start();
    expect(loaded.calls).toEqual([
      "launchctl print gui/501/dev.recallmeet.agent",
      "launchctl kickstart gui/501/dev.recallmeet.agent",
    ]);
  });

  it("reports state, tails the log and uninstalls", async () => {
    const runner = makeRunner(() => ({ stdout: "state = running" }));
    const manager = serviceFor(ctx("darwin", runner));
    expect(await manager.status()).toEqual({ installed: true, active: true, detail: "running" });
    await manager.logs(true);
    expect(runner.calls.at(-1)).toBe(`stream tail -n 200 -f ${join(home, "Library", "Logs", "recall-meet.log")}`);
    await manager.install();
    await manager.uninstall();
    expect(existsSync(plistFile())).toBe(false);
    const stopped = makeRunner(() => ({ code: 113 }));
    expect(await serviceFor(ctx("darwin", stopped)).status()).toEqual({
      installed: false,
      active: false,
      detail: "not running",
    });
  });
});

describe("serviceFor", () => {
  it("refuses unsupported platforms and points Windows users to WSL2", () => {
    expect(() => serviceFor(ctx("win32"))).toThrow(/WSL2/);
  });
});
