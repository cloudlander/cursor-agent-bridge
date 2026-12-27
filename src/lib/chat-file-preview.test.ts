import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { beforeAll, describe, expect, it } from "vitest";

import { encodeWorkspaceFileToken } from "./workspace-path-rewrite.js";

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

type Info = {
  kind: string;
  name: string;
  lang: string;
  previewUrl: string;
  downloadUrl: string;
} | null;
type Preview = { previewInfo: (href: string) => Info };

let p: Preview;

const b64 = (file: string, query = "?download=1") =>
  `/api/workspace-file/b64/${encodeWorkspaceFileToken(file)}${query}`;

beforeAll(() => {
  const window = new Window();
  (globalThis as Record<string, unknown>).window = window;
  new Function(readFileSync(path.join(root, "public/chat-file-preview.js"), "utf8")).call(window);
  p = (window as unknown as { ChatFilePreview: Preview }).ChatFilePreview;
});

describe("ChatFilePreview.previewInfo", () => {
  it("previews images with the plain URL", () => {
    const info = p.previewInfo(b64("/tmp/out/chart.PNG"));
    expect(info).toMatchObject({ kind: "image", name: "chart.PNG" });
    expect(info?.previewUrl).not.toContain("?");
    expect(info?.downloadUrl).toMatch(/\?download=1$/);
  });

  it("uses inline=1 for pdf, video and audio", () => {
    expect(p.previewInfo(b64("/tmp/a.pdf"))?.previewUrl).toMatch(/\?inline=1$/);
    expect(p.previewInfo(b64("/tmp/a.mp4"))).toMatchObject({ kind: "video" });
    expect(p.previewInfo(b64("/tmp/a.mp3"))?.previewUrl).toMatch(/\?inline=1$/);
  });

  it("previews text and markdown, with a highlight language", () => {
    expect(p.previewInfo(b64("/tmp/1185914/app.log"))).toMatchObject({ kind: "text", lang: "" });
    expect(p.previewInfo(b64("/tmp/q.sql"))).toMatchObject({ kind: "text", lang: "sql" });
    expect(p.previewInfo(b64("/tmp/README.md"))).toMatchObject({ kind: "markdown" });
    expect(p.previewInfo(b64("/tmp/flow.mmd"))).toMatchObject({ kind: "mermaid" });
    expect(p.previewInfo(b64("/tmp/flow.mermaid"))).toMatchObject({ kind: "mermaid" });
  });

  it("handles unicode paths and a bridge URL prefix", () => {
    const info = p.previewInfo(`/proxy/x${b64("/tmp/报告.json")}`);
    expect(info).toMatchObject({ kind: "text", name: "报告.json", lang: "json" });
    expect(info?.previewUrl.startsWith("/proxy/x/api/workspace-file/b64/")).toBe(true);
  });

  it("reads ?path= links", () => {
    const href = `/api/workspace-file?path=${encodeURIComponent("/tmp/a b.txt")}&download=1`;
    const info = p.previewInfo(href);
    expect(info).toMatchObject({ kind: "text", name: "a b.txt" });
    expect(info?.previewUrl).toContain("path=");
    expect(info?.previewUrl).not.toContain("download");
  });

  it("does not preview archives, office files, or other links", () => {
    expect(p.previewInfo(b64("/tmp/a.zip"))).toBeNull();
    expect(p.previewInfo(b64("/tmp/a.xlsx"))).toBeNull();
    expect(p.previewInfo(b64("/tmp/noext"))).toBeNull();
    expect(p.previewInfo("https://example.com/a.pdf")).toBeNull();
    expect(p.previewInfo("/api/workspace-file/b64/***")).toBeNull();
  });
});
