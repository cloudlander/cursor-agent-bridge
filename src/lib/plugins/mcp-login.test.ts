import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import {
  applyPublicOAuthCallback,
  extractMcpLoginUrl,
  isLoopbackOnlyMcpOAuthLogin,
  loopbackRedirectTarget,
  pluginLoginScript,
  runPluginScriptLogin,
  rewriteOAuthRedirectUri,
  webOAuthCallbackEnabled,
} from "./mcp-login.js";

describe("extractMcpLoginUrl", () => {
  it("finds URL after Open this URL line", () => {
    const text = `MCP requires authentication.
Open this URL in your browser:
https://auth.example.com/authorize?client_id=abc

Listening on http://localhost:8787/callback`;
    expect(extractMcpLoginUrl(text)).toBe(
      "https://auth.example.com/authorize?client_id=abc",
    );
  });

  it("finds URL after browser: line", () => {
    const text = `MCP 'x' requires authentication.
Open this URL in your browser:
https://auth.example.com/o?state=1

Listening on http://localhost:8787/callback`;
    expect(extractMcpLoginUrl(text)).toBe("https://auth.example.com/o?state=1");
  });

  it("falls back to first https URL in output", () => {
    expect(extractMcpLoginUrl("see https://auth.test/o?id=1 for login")).toBe(
      "https://auth.test/o?id=1",
    );
  });
});

describe("rewriteOAuthRedirectUri", () => {
  it("sets redirect_uri query param", () => {
    const login =
      "https://auth.example.com/o?client_id=a&redirect_uri=http%3A%2F%2Flocalhost%3A8787%2Fcallback";
    const out = rewriteOAuthRedirectUri(
      login,
      "https://app.example.com/callback",
    );
    expect(new URL(out).searchParams.get("redirect_uri")).toBe(
      "https://app.example.com/callback",
    );
  });
});

describe("webOAuthCallbackEnabled", () => {
  it("is off unless explicitly enabled", () => {
    const prev = process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK;
    delete process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK;
    expect(webOAuthCallbackEnabled()).toBe(false);
    process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK = "1";
    expect(webOAuthCallbackEnabled()).toBe(true);
    if (prev === undefined) delete process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK;
    else process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK = prev;
  });
});

describe("isLoopbackOnlyMcpOAuthLogin", () => {
  it("detects Atlassian authorize URLs", () => {
    expect(
      isLoopbackOnlyMcpOAuthLogin(
        "https://auth.atlassian.com/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A8787%2Fcallback",
      ),
    ).toBe(true);
  });
});

describe("loopbackRedirectTarget", () => {
  it("reads the localhost redirect registered with the IdP", () => {
    const login =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A8787%2Fcallback&state=abc";
    expect(loopbackRedirectTarget(login)).toEqual({
      callbackUrl: "http://localhost:8787/callback",
      port: 8787,
    });
  });
});

describe("applyPublicOAuthCallback", () => {
  it("keeps loopback by default even with public origin", () => {
    const login = "https://auth.example.com/o?redirect_uri=http%3A%2F%2F127.0.0.1%3A8787%2Fcallback";
    const prev = process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK;
    delete process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK;
    const { loginUrl, callbackUrl, callbackViaWeb, callbackHostRewrite, publicCallbackUrl } =
      applyPublicOAuthCallback(login, "https://cai.example.com/proxy/8100/agent-1");
    expect(callbackViaWeb).toBe(false);
    expect(callbackHostRewrite).toBe(true);
    expect(callbackUrl).toBe("http://127.0.0.1:8787/callback");
    expect(publicCallbackUrl).toBe(
      "https://cai.example.com/proxy/8100/agent-1/callback",
    );
    expect(loginUrl).toBe(login);
    if (prev === undefined) delete process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK;
    else process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK = prev;
  });

  it("rewrites when web callback env is on and provider allows it", () => {
    const login =
      "https://auth.example.com/o?client_id=x&redirect_uri=https%3A%2F%2Fapp.example%2Fcb";
    const prev = process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK;
    process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK = "1";
    const { loginUrl, callbackUrl, callbackViaWeb, callbackHostRewrite } =
      applyPublicOAuthCallback(login, "https://cai.example.com");
    expect(callbackViaWeb).toBe(true);
    expect(callbackHostRewrite).toBe(false);
    expect(callbackUrl).toBe("https://cai.example.com/callback");
    expect(loginUrl).toContain("redirect_uri=");
    expect(decodeURIComponent(new URL(loginUrl!).searchParams.get("redirect_uri")!)).toBe(
      callbackUrl,
    );
    if (prev === undefined) delete process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK;
    else process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK = prev;
  });

  it("never rewrites Atlassian when web callback env is on", () => {
    const login =
      "https://auth.atlassian.com/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A8787%2Fcallback";
    const prev = process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK;
    process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK = "1";
    const { loginUrl, callbackViaWeb, callbackHostRewrite } = applyPublicOAuthCallback(
      login,
      "https://cai.example.com",
    );
    expect(callbackViaWeb).toBe(false);
    expect(callbackHostRewrite).toBe(true);
    expect(loginUrl).toBe(login);
    if (prev === undefined) delete process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK;
    else process.env.CURSOR_BRIDGE_MCP_OAUTH_WEB_CALLBACK = prev;
  });

  it("keeps loopback callback without public origin", () => {
    const login = "https://auth.example.com/o";
    const { callbackUrl } = applyPublicOAuthCallback(login, undefined);
    expect(callbackUrl).toBe("http://127.0.0.1:8787/callback");
  });
});

describe("plugin login script", () => {
  const mkRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "plugin-login-"));

  it("applies only to stdio servers that ship login.sh", () => {
    const root = mkRoot();
    expect(pluginLoginScript(root, { command: "python" })).toBeUndefined();
    fs.writeFileSync(path.join(root, "login.sh"), "#!/bin/sh\n");
    expect(pluginLoginScript(root, { command: "python" })).toBe(path.join(root, "login.sh"));
    expect(pluginLoginScript(root, { url: "https://mcp.example.com" })).toBeUndefined();
    expect(pluginLoginScript(root, undefined)).toBeUndefined();
  });

  it("asks for setup when the venv is missing", async () => {
    const root = mkRoot();
    const script = path.join(root, "login.sh");
    fs.writeFileSync(script, "#!/bin/sh\n");
    const res = await runPluginScriptLogin(root, script, "k-missing-venv");
    expect(res.ok).toBe(false);
    expect(res.hint).toContain("setup.sh");
  });

  it("does not require a venv when the plugin ships run.sh", async () => {
    const root = mkRoot();
    fs.writeFileSync(path.join(root, "run.sh"), "#!/bin/sh\n");
    const script = path.join(root, "login.sh");
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho "https://slack.com/oauth/v2/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A8765%2Fcallback"\nsleep 5\n',
    );
    const res = await runPluginScriptLogin(root, script, "k-run-sh");
    expect(res.ok).toBe(true);
    expect(res.loginUrl).toContain("slack.com/oauth/v2/authorize");
  });

  it("returns the authorize URL printed by login.sh --no-browser", async () => {
    const root = mkRoot();
    fs.mkdirSync(path.join(root, ".venv", "bin"), { recursive: true });
    fs.writeFileSync(path.join(root, ".venv", "bin", "python"), "");
    const script = path.join(root, "login.sh");
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho "visit:"\necho "https://slack.com/oauth/v2/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A8765%2Fcallback"\nsleep 5\n',
    );
    const res = await runPluginScriptLogin(root, script, "k-script-login");
    expect(res.ok).toBe(true);
    expect(res.loginUrl).toContain("slack.com/oauth/v2/authorize");
    expect(res.callbackUrl).toBe("http://localhost:8765/callback");
  });
});
