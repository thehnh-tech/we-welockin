// Server-side only. The browser receives a short-lived TURN username and
// password. The API key and bearer token stay on the room server.
function config() {
  const key = process.env.CLOUDFLARE_TURN_KEY_ID?.trim();
  const token = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();
  if (!key || !/^[A-Za-z0-9_-]+$/.test(key) || !token) return null;
  return { key, token };
}

export function managedTurnEnabled(): boolean {
  return config() !== null;
}

// Only Cloudflare's TURN endpoints. Browsers block port 53. An invalid URL
// in the RTCConfiguration can reject the entire peer connection.
const TURN_URL = /^turn:turn\.cloudflare\.com(?::(?:3478|80))?(?:\?transport=(?:udp|tcp))?$/i;
const TURNS_URL = /^turns:turn\.cloudflare\.com(?::(?:5349|443))?(?:\?transport=tcp)?$/i;

function normalize(value: unknown): RTCIceServer[] {
  const servers: RTCIceServer[] = [];
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (!entry || typeof entry !== "object") continue;
    const { urls, username, credential } = entry;
    if (
      typeof username !== "string" || !username.trim() ||
      typeof credential !== "string" || !credential.trim()
    ) continue;
    const allowed = (Array.isArray(urls) ? urls : [urls]).filter(
      (url): url is string => typeof url === "string" && (TURN_URL.test(url) || TURNS_URL.test(url))
    );
    if (allowed.length) servers.push({ urls: [...new Set(allowed)], username, credential });
  }
  return servers;
}

export async function managedTurnServers(): Promise<RTCIceServer[]> {
  const settings = config();
  if (!settings) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${settings.key}/credentials/generate`;
    const response = await fetch(url, {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${settings.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl: 43_200 }),
      signal: controller.signal,
    });
    if (!response.ok) return [];
    return normalize((await response.json())?.iceServers);
  } catch {
    // Never surface upstream response bodies, credentials or request details.
    return [];
  } finally {
    clearTimeout(timer);
  }
}
