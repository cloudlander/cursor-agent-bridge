import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

import type { BridgeConfig } from "./config.js";
import {
  classifyWorkspaceFile,
  contentDispositionAttachment,
  handleWorkspaceFile,
  isAllowedWorkspaceFile,
  resolveWorkspaceFilePath,
  workspaceFileUrlForPath,
} from "./workspace-file.js";
import { workspaceFileB64Url } from "./workspace-path-rewrite.js";

function baseConfig(workspace: string): BridgeConfig {
  return {
    agentBin: "agent",
    acpCommand: "agent",
    acpArgs: ["acp"],
    acpEnv: {},
    host: "127.0.0.1",
    port: 0,
    defaultModel: "default",
    mode: "ask",
    force: false,
    approveMcps: false,
    strictModel: true,
    workspace,
    timeoutMs: 30_000,
    sessionsLogPath: path.join(workspace, "sessions.log"),
    chatOnlyWorkspace: false,
    chatOnlyWorkspaceExplicit: false,
    verbose: false,
    verboseFull: false,
    maxMode: false,
    promptViaStdin: false,
    useAcp: false,
    acpSkipAuthenticate: false,
    acpRawDebug: false,
    configDirs: [],
    multiPort: false,
    winCmdlineMax: 8191,
    contextPreamble: false,
    appSegment: "cursor-agent",
    cdswBypassAuthentication: true,
    bridgePackageVersion: "test",
  };
}

describe("workspace-file", () => {
  let tmpDir: string;
  let config: BridgeConfig;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-file-"));
    config = baseConfig(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allows images under workspace", () => {
    const assetsDir = path.join(tmpDir, ".cursor", "projects", "p", "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const img = path.join(assetsDir, "diagram.png");
    fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const resolved = resolveWorkspaceFilePath(img, config);
    expect(resolved).toBeTruthy();
    expect(isAllowedWorkspaceFile(resolved!, config)).toBe(true);
  });

  it("allows downloadable text under workspace", () => {
    const doc = path.join(tmpDir, "notes.txt");
    fs.writeFileSync(doc, "hello");
    const resolved = resolveWorkspaceFilePath(doc, config);
    expect(resolved).toBeTruthy();
    expect(isAllowedWorkspaceFile(resolved!, config)).toBe(false);
    expect(classifyWorkspaceFile(resolved!, config)).toBe("download");
  });

  it("allows files under managed outputs dir", () => {
    const outDir = path.join(tmpDir, ".cursor-api-proxy", "outputs");
    fs.mkdirSync(outDir, { recursive: true });
    const report = path.join(outDir, "report.pdf");
    fs.writeFileSync(report, "%PDF-1.4");
    const resolved = resolveWorkspaceFilePath(report, config);
    expect(resolved).toBeTruthy();
    expect(classifyWorkspaceFile(resolved!, config)).toBe("download");
  });

  it("rejects paths outside workspace", () => {
    const outside = path.join(os.tmpdir(), `outside-${Date.now()}.png`);
    fs.writeFileSync(outside, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    try {
      const resolved = resolveWorkspaceFilePath(outside, config);
      expect(resolved).toBeTruthy();
      expect(isAllowedWorkspaceFile(resolved!, config)).toBe(false);
    } finally {
      fs.unlinkSync(outside);
    }
  });

  it("builds proxy URL for absolute paths", () => {
    const url = workspaceFileUrlForPath("/home/user/proj/assets/a.png");
    expect(url).toBe("/api/workspace-file?path=%2Fhome%2Fuser%2Fproj%2Fassets%2Fa.png");
  });

  it("blocks sensitive basenames under workspace", () => {
    const envFile = path.join(tmpDir, ".env");
    fs.writeFileSync(envFile, "SECRET=1");
    const resolved = resolveWorkspaceFilePath(envFile, config);
    expect(resolved).toBeTruthy();
    expect(classifyWorkspaceFile(resolved!, config)).toBeNull();
  });

  it("builds download URL when requested", () => {
    const url = workspaceFileUrlForPath("/tmp/report.pdf", true);
    expect(url).toContain("download=1");
  });

  it("classifies svg under uploads as download not inline image", () => {
    const upDir = path.join(tmpDir, ".cursor-api-proxy", "uploads");
    fs.mkdirSync(upDir, { recursive: true });
    const svg = path.join(upDir, "chart.svg");
    fs.writeFileSync(svg, "<svg></svg>");
    const resolved = resolveWorkspaceFilePath(svg, config)!;
    expect(classifyWorkspaceFile(resolved, config)).toBe("download");
  });

  it("classifies agent svg under outputs as inline image", () => {
    const outDir = path.join(tmpDir, ".cursor-api-proxy", "outputs");
    fs.mkdirSync(outDir, { recursive: true });
    const svg = path.join(outDir, "diagram.svg");
    fs.writeFileSync(svg, "<svg></svg>");
    const resolved = resolveWorkspaceFilePath(svg, config)!;
    expect(classifyWorkspaceFile(resolved, config)).toBe("inline-image");
    expect(isAllowedWorkspaceFile(resolved, config)).toBe(true);
  });

  it("classifies workspace-root agent svg as inline image", () => {
    const svg = path.join(tmpDir, "plot.svg");
    fs.writeFileSync(svg, "<svg></svg>");
    const resolved = resolveWorkspaceFilePath(svg, config)!;
    expect(classifyWorkspaceFile(resolved, config)).toBe("inline-image");
  });

  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

  it("serves extensionless png uploads in a named workspace as image/png", async () => {
    const uploads = path.join(
      tmpDir,
      "workspaces",
      "ws_9f4eadce433e5277",
      ".cursor-api-proxy",
      "uploads",
    );
    fs.mkdirSync(uploads, { recursive: true });
    const img = path.join(uploads, "1794965387901-0f341206-upload");
    fs.writeFileSync(img, PNG);

    const resolved = resolveWorkspaceFilePath(img, config)!;
    expect(classifyWorkspaceFile(resolved, config)).toBe("inline-image");

    const server = http.createServer((req, res) => handleWorkspaceFile(req, res, config));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/api/workspace-file?path=${encodeURIComponent(img)}`,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("content-disposition")).toBeNull();
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.subarray(0, 8)).toEqual(PNG.subarray(0, 8));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not serve an extensionless png outside uploads", () => {
    const img = path.join(tmpDir, "loose-upload");
    fs.writeFileSync(img, PNG);
    const resolved = resolveWorkspaceFilePath(img, config)!;
    expect(classifyWorkspaceFile(resolved, config)).toBeNull();
  });

  it("classifies extensionless non-images in named workspace uploads as download", () => {
    const uploads = path.join(
      tmpDir,
      "workspaces",
      "ws_9f4eadce433e5277",
      ".cursor-api-proxy",
      "uploads",
    );
    fs.mkdirSync(uploads, { recursive: true });
    const doc = path.join(uploads, "1794965387901-0f341206-upload");
    fs.writeFileSync(doc, "not an image");
    const resolved = resolveWorkspaceFilePath(doc, config)!;
    expect(classifyWorkspaceFile(resolved, config)).toBe("download");
  });

  it("downloads any file in a user workspace via the base64 route", async () => {
    const wsDir = path.join(tmpDir, "workspaces", "ws_9f4eadce433e5277");
    fs.mkdirSync(wsDir, { recursive: true });
    const script = path.join(wsDir, "run.py");
    fs.writeFileSync(script, "print(1)");
    const env = path.join(wsDir, ".env");
    fs.writeFileSync(env, "SECRET=1");

    const server = http.createServer((req, res) => handleWorkspaceFile(req, res, config));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const url = (p: string) =>
      `http://127.0.0.1:${port}${workspaceFileB64Url(p, true)}`;
    try {
      const ok = await fetch(url(script));
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-disposition")).toContain('filename="run.py"');
      expect(await ok.text()).toBe("print(1)");
      expect((await fetch(url(env))).status).toBe(404);
      const bad = await fetch(`http://127.0.0.1:${port}/api/workspace-file/b64/***`);
      expect(bad.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("plays audio/video inline with range support, but still downloads by default", async () => {
    const wsDir = path.join(tmpDir, "workspaces", "ws_9f4eadce433e5277");
    fs.mkdirSync(wsDir, { recursive: true });
    const video = path.join(wsDir, "clip.mp4");
    fs.writeFileSync(video, "0123456789");

    const server = http.createServer((req, res) => handleWorkspaceFile(req, res, config));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}${workspaceFileB64Url(video, false)}`;
    try {
      expect(base).toContain("inline=1&kind=video");
      const full = await fetch(base);
      expect(full.status).toBe(200);
      expect(full.headers.get("content-type")).toBe("video/mp4");
      expect(full.headers.get("content-disposition")).toBe("inline");
      expect(full.headers.get("accept-ranges")).toBe("bytes");

      const part = await fetch(base, { headers: { range: "bytes=2-5" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe("bytes 2-5/10");
      expect(await part.text()).toBe("2345");

      const bad = await fetch(base, { headers: { range: "bytes=50-" } });
      expect(bad.status).toBe(416);

      const dl = await fetch(`http://127.0.0.1:${port}${workspaceFileB64Url(video, true)}`);
      expect(dl.headers.get("content-disposition")).toContain("attachment");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("downloads files with non-ASCII names without crashing", async () => {
    const wsDir = path.join(tmpDir, "workspaces", "ws_9f4eadce433e5277");
    fs.mkdirSync(wsDir, { recursive: true });
    const name = 'Cloudera_support_报告（V2）_"CORS403".md';
    const doc = path.join(wsDir, name);
    fs.writeFileSync(doc, "# report");

    const server = http.createServer((req, res) => handleWorkspaceFile(req, res, config));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}${workspaceFileB64Url(doc, true)}`;
    try {
      const res = await fetch(url);
      expect(res.status).toBe(200);
      const cd = res.headers.get("content-disposition")!;
      expect(cd).toContain('filename="Cloudera_support____V2___CORS403_.md"');
      expect(cd).toContain(
        "filename*=UTF-8''Cloudera_support_%E6%8A%A5%E5%91%8A%EF%BC%88V2%EF%BC%89_%22CORS403%22.md",
      );
      expect(await res.text()).toBe("# report");
      expect((await fetch(url)).status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("encodes attachment filenames per RFC 6266", () => {
    expect(contentDispositionAttachment("a b(1).txt")).toBe(
      `attachment; filename="a b(1).txt"; filename*=UTF-8''a%20b%281%29.txt`,
    );
    expect(contentDispositionAttachment("报告.md")).toBe(
      `attachment; filename="__.md"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.md`,
    );
  });
});
