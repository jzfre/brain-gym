import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/auth/login/route";
import { SESSION_COOKIE, SESSION_MAX_AGE_SEC, verifySessionToken } from "@/lib/auth";

const state = globalThis as typeof globalThis & { loginFailures?: unknown };
const login = (password: unknown, headers: Record<string, string> = {}) => POST(new Request("http://localhost/api/auth/login", {
  method: "POST", body: JSON.stringify({ password }), headers
}));

beforeEach(() => {
  delete state.loginFailures;
  delete process.env.LOGIN_CLIENT_IP_HEADER;
  vi.useRealTimers();
});

describe("login", () => {
  it("issues a valid HttpOnly session only for the correct password", async () => {
    const response = await login("test-password");
    expect(response.status).toBe(200);
    const token = response.cookies.get(SESSION_COOKIE)?.value;
    expect(token).toBeTruthy();
    expect(await verifySessionToken(token!, process.env.SESSION_SECRET!, SESSION_MAX_AGE_SEC)).toBe(true);
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("set-cookie")).toContain("SameSite=lax");
  });

  it.each([null, "", 42, "x".repeat(1025)])("rejects invalid input", async (password) => {
    expect((await login(password)).status).toBe(400);
  });

  it("limits repeated failures and permits retry after the window", async () => {
    vi.useFakeTimers();
    for (let i = 0; i < 10; i++) {
      const response = await login("wrong");
      expect(response.status).toBe(401);
      expect(response.cookies.get(SESSION_COOKIE)).toBeUndefined();
    }
    const blocked = await login("test-password");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
    vi.advanceTimersByTime(60_000);
    expect((await login("test-password")).status).toBe(200);
    vi.useRealTimers();
  });

  it("limits each client separately when the proxy header is configured", async () => {
    process.env.LOGIN_CLIENT_IP_HEADER = "x-real-ip";
    const attacker = { "x-real-ip": "203.0.113.9" };
    for (let i = 0; i < 10; i++) expect((await login("wrong", attacker)).status).toBe(401);
    expect((await login("test-password", attacker)).status).toBe(429);
    // Another client, including the owner, is not locked out by those failures.
    expect((await login("test-password", { "x-real-ip": "198.51.100.7" })).status).toBe(200);
    // Requests that bypass the proxy share one budget instead of escaping it.
    for (let i = 0; i < 10; i++) expect((await login("wrong")).status).toBe(401);
    expect((await login("test-password")).status).toBe(429);
  });

  it("uses the address appended by the nearest proxy and keeps a global backstop", async () => {
    process.env.LOGIN_CLIENT_IP_HEADER = "x-forwarded-for";
    for (let i = 0; i < 10; i++) {
      const spoofed = { "x-forwarded-for": `10.0.0.${i}, 203.0.113.9` };
      expect((await login("wrong", spoofed)).status).toBe(401);
    }
    expect((await login("test-password", { "x-forwarded-for": "1.1.1.1, 203.0.113.9" })).status).toBe(429);
    for (let i = 0; i < 290; i++) {
      expect((await login("wrong", { "x-forwarded-for": `198.51.100.${i}` })).status).toBe(401);
    }
    expect((await login("test-password", { "x-forwarded-for": "192.0.2.1" })).status).toBe(429);
  });
});
