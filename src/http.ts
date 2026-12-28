/** Reports whether a URL answers with a successful status within five seconds. */
export async function probe(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { "ngrok-skip-browser-warning": "1" } });
    return res.ok;
  } catch {
    return false;
  }
}
