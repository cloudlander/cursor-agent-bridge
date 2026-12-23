import { describe, expect, it } from "vitest";

import {
  createWorkspacePathRewriter,
  decodeWorkspaceFileToken,
  workspaceFileB64Url,
} from "./workspace-path-rewrite.js";

const WS = "/srv/bridge/workspaces/ws_0123456789abcdef";
const BRIDGE = "/srv/bridge";

function rewriteAll(text: string, chunkSize = text.length || 1): string {
  const rw = createWorkspacePathRewriter({ workspaceDir: WS, bridgeWorkspace: BRIDGE });
  let out = "";
  for (let i = 0; i < text.length; i += chunkSize) out += rw.push(text.slice(i, i + chunkSize));
  return out + rw.flush();
}

function tokenOf(out: string): string {
  const m = /\/api\/workspace-file\/b64\/([A-Za-z0-9_-]+)/.exec(out);
  return decodeWorkspaceFileToken(m![1]!)!;
}

describe("workspace-path-rewrite", () => {
  it("only strips the prefix for paths that cannot be served", () => {
    const rw = createWorkspacePathRewriter({
      workspaceDir: WS,
      bridgeWorkspace: BRIDGE,
      canServe: (p) => p.endsWith("ok.pdf"),
    });
    const text =
      `A ${WS}/ok.pdf B ${WS}/gone.pdf C \`${WS}/gone.txt\` D \`${WS}/ok.pdf\` E [x](${WS}/gone.png)`;
    const out = rw.push(text) + rw.flush();
    expect(out).toBe(
      `A [ok.pdf](${workspaceFileB64Url(`${WS}/ok.pdf`, true)}) B gone.pdf C \`gone.txt\` ` +
        `D [\`ok.pdf\`](${workspaceFileB64Url(`${WS}/ok.pdf`, true)}) E [x](gone.png)`,
    );
  });

  it("strips the workspace prefix and links the b64 path", () => {
    const full = `${WS}/out/report.pdf`;
    const out = rewriteAll(`Saved to ${full}.`);
    expect(out).toBe(`Saved to [out/report.pdf](${workspaceFileB64Url(full, true)}).`);
    expect(out).not.toContain("/srv/bridge");
    expect(tokenOf(out)).toBe(full);
  });

  it("is identical regardless of chunk boundaries", () => {
    const text =
      `See ${WS}/a/b.txt and \`${WS}/c.csv\` or [x](${WS}/d.png)\n` +
      "```\n" +
      `cat ${WS}/e.py\n` +
      "```\n";
    const whole = rewriteAll(text);
    for (const n of [1, 2, 3, 7, 13]) expect(rewriteAll(text, n)).toBe(whole);
  });

  it("links inline-code paths", () => {
    const full = `${WS}/c.csv`;
    expect(rewriteAll(`open \`${full}\` now`)).toBe(
      `open [\`c.csv\`](${workspaceFileB64Url(full, true)}) now`,
    );
  });

  it("only strips inside fenced code", () => {
    expect(rewriteAll("```\n" + `ls ${WS}/x/y.txt\n` + "```")).toBe(
      "```\nls x/y.txt\n```",
    );
  });

  it("rewrites markdown link targets and images", () => {
    const doc = `${WS}/doc.md`;
    const img = `${WS}/pic.png`;
    expect(rewriteAll(`[doc](${doc})`)).toBe(`[doc](${workspaceFileB64Url(doc, true)})`);
    expect(rewriteAll(`![p](${img})`)).toBe(`![p](${workspaceFileB64Url(img, false)})`);
  });

  it("does not nest links inside a link label", () => {
    const doc = `${WS}/doc.md`;
    expect(rewriteAll(`[${doc}](${doc})`)).toBe(`[doc.md](${workspaceFileB64Url(doc, true)})`);
  });

  it("falls back to the bridge workspace root", () => {
    const full = `${BRIDGE}/other/x.txt`;
    expect(rewriteAll(`${full}`)).toBe(`[other/x.txt](${workspaceFileB64Url(full, true)})`);
  });

  it("leaves unrelated paths and mid-path matches alone", () => {
    const text = `/etc/passwd and /opt${WS}/x and ${BRIDGE}ish/y`;
    expect(rewriteAll(text)).toBe(text);
  });

  it("handles file:// urls", () => {
    const full = `${WS}/a.txt`;
    expect(rewriteAll(`file://${full}`)).toBe(`[a.txt](${workspaceFileB64Url(full, true)})`);
  });

  it("flushes a path held at end of stream", () => {
    const full = `${WS}/tail.txt`;
    const rw = createWorkspacePathRewriter({ workspaceDir: WS });
    expect(rw.push(`x ${full}`)).toBe("x ");
    expect(rw.flush()).toBe(`[tail.txt](${workspaceFileB64Url(full, true)})`);
  });

  it("embeds audio/video only for image syntax, downloads otherwise", () => {
    const mp4 = `${WS}/clip.mp4`;
    const mp3 = `${WS}/a.mp3`;
    expect(rewriteAll(`![v](${mp4})`)).toBe(`![v](${workspaceFileB64Url(mp4, false)})`);
    expect(workspaceFileB64Url(mp4, false)).toMatch(/\?inline=1&kind=video$/);
    expect(workspaceFileB64Url(mp3, false)).toMatch(/\?inline=1&kind=audio$/);
    expect(rewriteAll(`[v](${mp4})`)).toBe(`[v](${workspaceFileB64Url(mp4, true)})`);
  });

  describe("<bridge-file> tags", () => {
    it("links a tagged path under the workspace and drops the tag", () => {
      const full = `${WS}/out/my report.pdf`;
      expect(rewriteAll(`Saved <bridge-file>${full}</bridge-file>.`)).toBe(
        `Saved [out/my report.pdf](${workspaceFileB64Url(full, true)}).`,
      );
    });

    it("links tagged paths outside the roots with the full path as label", () => {
      const full = "/tmp/exports/data_1.csv";
      const rw = createWorkspacePathRewriter({ workspaceDir: "" });
      expect(rw.push(`<bridge-file>${full}</bridge-file>`) + rw.flush()).toBe(
        `[/tmp/exports/data\\_1.csv](${workspaceFileB64Url(full, true)})`,
      );
    });

    it("keeps only the label in code, when not servable, or when relative", () => {
      const rw = createWorkspacePathRewriter({
        workspaceDir: WS,
        canServe: (p) => !p.endsWith("gone.txt"),
      });
      const text =
        `\`<bridge-file>${WS}/a.txt</bridge-file>\` <bridge-file>${WS}/gone.txt</bridge-file> ` +
        "<bridge-file>rel/x.txt</bridge-file>\n```\n" +
        `<bridge-file>${WS}/b.txt</bridge-file>\n` +
        "```";
      expect(rw.push(text) + rw.flush()).toBe("`a.txt` gone.txt rel/x.txt\n```\nb.txt\n```");
    });

    it("is identical regardless of chunk boundaries", () => {
      const text = `A <bridge-file>${WS}/x/y.txt</bridge-file> B <bridge-file>/opt/z.log</bridge-file> C`;
      const whole = rewriteAll(text);
      expect(whole).not.toContain("bridge-file");
      for (const n of [1, 2, 5, 11]) expect(rewriteAll(text, n)).toBe(whole);
    });

    it("emits an unclosed tag as plain text at the end of the turn", () => {
      const rw = createWorkspacePathRewriter({ workspaceDir: "" });
      expect(rw.push("x <bridge-file>/tmp/a")).toBe("x ");
      expect(rw.flush()).toBe("<bridge-file>/tmp/a");
    });
  });
});
