import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { download } from "../src/recall.ts";
import { defaultDeps } from "../src/server.ts";
import { readVersion } from "../src/version.ts";
import { cleanup, makeConfig } from "./support.ts";

const dir = mkdtempSync(join(tmpdir(), "recall-runtime-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("download", () => {
  it("streams the response body into the destination file", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("video-bytes")));
    const dest = join(dir, "video.mp4");
    await download("https://dl.test/v", dest);
    expect(readFileSync(dest, "utf8")).toBe("video-bytes");
  });

  it("fails on HTTP errors and empty bodies", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("nope", { status: 403 })));
    await expect(download("https://dl.test/v", join(dir, "x"))).rejects.toThrow(/Download failed \(403\)/);
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 200 })));
    await expect(download("https://dl.test/v", join(dir, "x"))).rejects.toThrow(/Download failed/);
  });
});

describe("defaultDeps", () => {
  it("probes URLs and reports reachability", async () => {
    const deps = defaultDeps(makeConfig());
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("ok")));
    expect(await deps.probe("http://x/health")).toBe(true);
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("no", { status: 502 })));
    expect(await deps.probe("http://x/health")).toBe(false);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("refused")));
    expect(await deps.probe("http://x/health")).toBe(false);
    expect(deps.now()).toBeInstanceOf(Date);
  });
});

describe("readVersion", () => {
  it("reads the version from package.json", () => {
    expect(readVersion()).toBe(JSON.parse(readFileSync("package.json", "utf8")).version);
  });
});
