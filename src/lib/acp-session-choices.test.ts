import { describe, expect, it } from "vitest";

import { isAcpServerStatusChunk } from "./acp-connection.js";
import { acpSessionChoices, planAcpModelSelection } from "./acp-model.js";

const claudeSession = {
  configOptions: [
    {
      id: "model",
      category: "model",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "sonnet", name: "Sonnet 5.5" },
      ],
    },
    {
      id: "effort",
      name: "Effort",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "fast",
      name: "Fast mode",
      currentValue: "off",
      options: [
        { value: "off", name: "Off" },
        { value: "on", name: "On" },
      ],
    },
    { id: "ultracode", options: [{ value: "off" }, { value: "on" }] },
  ],
};

describe("acpSessionChoices", () => {
  it("offers effort and fast, without the default entry", () => {
    expect(acpSessionChoices(claudeSession)).toEqual([
      {
        id: "effort",
        label: "Effort",
        values: [
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
        current: "default",
      },
      {
        id: "fast",
        label: "Fast mode",
        values: [
          { value: "off", label: "Off" },
          { value: "on", label: "On" },
        ],
        current: "off",
      },
    ]);
  });

  it("is empty when the agent reports neither", () => {
    expect(acpSessionChoices({ configOptions: [] })).toEqual([]);
    expect(acpSessionChoices(undefined)).toEqual([]);
  });

  it("matches what the model id suffixes select", () => {
    const models = [{ modelId: "sonnet", name: "Sonnet 5.5" }];
    expect(planAcpModelSelection("sonnet-high-fast", models)).toMatchObject({
      action: "set",
      modelId: "sonnet",
      parameters: { effort: "high", fast: true },
    });
  });
});

describe("isAcpServerStatusChunk", () => {
  it("recognises Claude's MCP status line only", () => {
    expect(
      isAcpServerStatusChunk({ _meta: { claudeCode: { kind: "mcpServerStatus" } } }),
    ).toBe(true);
    expect(isAcpServerStatusChunk({ _meta: { claudeCode: { kind: "other" } } })).toBe(false);
    expect(isAcpServerStatusChunk({})).toBe(false);
    expect(isAcpServerStatusChunk(undefined)).toBe(false);
  });
});
