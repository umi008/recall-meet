import { afterEach, describe, expect, it, vi } from "vitest";
import { openTunnel, resolvePublicUrl, websocketUrl } from "../src/tunnel.ts";
import { makeConfig, cleanup } from "./support.ts";

const ngrok = vi.hoisted(() => ({ forward: vi.fn() }));
vi.mock("@ngrok/ngrok", () => ({ default: ngrok }));

afterEach(() => {
  ngrok.forward.mockReset();
  cleanup();
});

const listener = (url: string | null) => ({ url: () => url, close: vi.fn(() => Promise.resolve()) });

describe("openTunnel", () => {
  it("opens an in-process ngrok tunnel to the local receiver and closes it", async () => {
    const fake = listener("https://demo.ngrok.app/");
    ngrok.forward.mockResolvedValue(fake);
    const tunnel = await openTunnel(makeConfig({ ngrokAuthtoken: "tok", ngrokDomain: "demo.ngrok.app", port: 9100 }));
    expect(ngrok.forward).toHaveBeenCalledWith({ addr: "127.0.0.1:9100", authtoken: "tok", domain: "demo.ngrok.app" });
    expect(tunnel).toMatchObject({ provider: "ngrok", url: "https://demo.ngrok.app" });
    await tunnel.close();
    expect(fake.close).toHaveBeenCalledOnce();
  });

  it("lets ngrok assign a domain when none is configured", async () => {
    ngrok.forward.mockResolvedValue(listener("https://random.ngrok.app"));
    await openTunnel(makeConfig({ ngrokAuthtoken: "tok", ngrokDomain: "" }));
    expect(ngrok.forward.mock.calls[0][0].domain).toBeUndefined();
  });

  it("requires an authtoken and a reported URL", async () => {
    await expect(openTunnel(makeConfig({ ngrokAuthtoken: "" }))).rejects.toThrow(/NGROK_AUTHTOKEN/);
    const fake = listener(null);
    ngrok.forward.mockResolvedValue(fake);
    await expect(openTunnel(makeConfig({ ngrokAuthtoken: "tok" }))).rejects.toThrow(/public URL/);
    expect(fake.close).toHaveBeenCalledOnce();
  });

  it("uses the manual provider without starting any process", async () => {
    const tunnel = await openTunnel(makeConfig({ tunnel: "manual", publicUrl: "https://tunnel.example.com" }));
    expect(tunnel).toMatchObject({ provider: "manual", url: "https://tunnel.example.com" });
    await tunnel.close();
    expect(ngrok.forward).not.toHaveBeenCalled();
    await expect(openTunnel(makeConfig({ tunnel: "manual", publicUrl: "" }))).rejects.toThrow(/PUBLIC_URL/);
  });
});

describe("resolvePublicUrl", () => {
  const state = { publicUrl: "https://state.example.com/", pid: 1, startedAt: "2026-12-17T00:00:00.000Z" };

  it("prefers PUBLIC_URL, then the daemon state, then NGROK_DOMAIN", () => {
    const cfg = makeConfig({ publicUrl: "https://public.example.com", ngrokDomain: "demo.ngrok.app" });
    expect(resolvePublicUrl(cfg, state)).toBe("https://public.example.com");
    expect(resolvePublicUrl({ ...cfg, publicUrl: "" }, state)).toBe("https://state.example.com");
    expect(resolvePublicUrl({ ...cfg, publicUrl: "" }, null)).toBe("https://demo.ngrok.app");
    expect(resolvePublicUrl({ ...cfg, publicUrl: "", ngrokDomain: "" }, null)).toBe("");
  });
});

describe("websocketUrl", () => {
  it("maps http(s) to ws(s) and encodes the token", () => {
    expect(websocketUrl("https://a.example.com", "t k")).toBe("wss://a.example.com/ws/?token=t%20k");
    expect(websocketUrl("http://a.example.com", "t")).toBe("ws://a.example.com/ws/?token=t");
  });
});
