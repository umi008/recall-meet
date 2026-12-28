import type { Config } from "./config.ts";
import type { RuntimeState } from "./state.ts";

export interface Tunnel {
  provider: Config["tunnel"];
  url: string;
  close: () => Promise<void>;
}

const trimUrl = (url: string): string => url.replace(/\/+$/, "");

async function openNgrok(cfg: Config): Promise<Tunnel> {
  if (!cfg.ngrokAuthtoken) throw new Error("NGROK_AUTHTOKEN is required for the ngrok tunnel");
  const { default: ngrok } = await import("@ngrok/ngrok");
  const listener = await ngrok.forward({
    addr: `127.0.0.1:${cfg.port}`,
    authtoken: cfg.ngrokAuthtoken,
    domain: cfg.ngrokDomain || undefined,
  });
  const url = listener.url();
  if (!url) {
    await listener.close();
    throw new Error("ngrok did not report a public URL");
  }
  return { provider: "ngrok", url: trimUrl(url), close: () => listener.close() };
}

function openManual(cfg: Config): Tunnel {
  if (!cfg.publicUrl) throw new Error("PUBLIC_URL is required when TUNNEL=manual");
  return { provider: "manual", url: cfg.publicUrl, close: () => Promise.resolve() };
}

/** Opens the configured tunnel provider: in-process ngrok, or a user-run tunnel given as PUBLIC_URL. */
export async function openTunnel(cfg: Config): Promise<Tunnel> {
  return cfg.tunnel === "manual" ? openManual(cfg) : openNgrok(cfg);
}

/** Resolves the public base URL: PUBLIC_URL, then daemon state, then NGROK_DOMAIN. */
export function resolvePublicUrl(cfg: Config, state: RuntimeState | null): string {
  if (cfg.publicUrl) return cfg.publicUrl;
  if (state?.publicUrl) return trimUrl(state.publicUrl);
  return cfg.ngrokDomain ? `https://${cfg.ngrokDomain}` : "";
}

/** Converts a public http(s) base URL into the receiver websocket URL Recall connects to. */
export function websocketUrl(publicUrl: string, token: string): string {
  return `${publicUrl.replace(/^http/, "ws")}/ws/?token=${encodeURIComponent(token)}`;
}
