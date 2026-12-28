import { describe, expect, it } from "vitest";
import { systemRunner } from "../src/runner.ts";

describe("systemRunner", () => {
  it("captures output and exit codes without rejecting", async () => {
    const ok = await systemRunner.run(process.execPath, ["-e", "process.stdout.write('hi')"]);
    expect(ok).toEqual({ code: 0, stdout: "hi", stderr: "" });
    const failed = await systemRunner.run(process.execPath, ["-e", "process.stderr.write('bad'); process.exit(3)"]);
    expect(failed).toMatchObject({ code: 3, stderr: "bad" });
  });

  it("reports a missing command as a failed run", async () => {
    const missing = await systemRunner.run("recall-meet-no-such-command", []);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/ENOENT/);
  });

  it("streams a command and returns its exit code", async () => {
    expect(await systemRunner.stream(process.execPath, ["-e", "process.exit(0)"])).toBe(0);
    expect(await systemRunner.stream(process.execPath, ["-e", "process.exit(5)"])).toBe(5);
    expect(await systemRunner.stream("recall-meet-no-such-command", [])).toBe(1);
  });
});
