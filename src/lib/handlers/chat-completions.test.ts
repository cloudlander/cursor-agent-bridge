import { describe, expect, it } from "vitest";

import { apiConversationSessionId } from "./chat-completions.js";

describe("apiConversationSessionId", () => {
  const path = "/v1/chat/completions";
  const first = [
    { role: "system", content: "You are helpful." },
    { role: "user", content: "list workspaces" },
  ];

  it("is stable as the conversation grows", () => {
    const later = [
      ...first,
      { role: "assistant", content: "Checking." },
      { role: "tool", content: "[]" },
    ];
    expect(apiConversationSessionId("owner", path, later)).toBe(
      apiConversationSessionId("owner", path, first),
    );
  });

  it("separates different system prompts, callers and paths", () => {
    const base = apiConversationSessionId("owner", path, first);
    const titleRequest = [
      { role: "system", content: "You are a title generator." },
      first[1]!,
    ];
    expect(apiConversationSessionId("owner", path, titleRequest)).not.toBe(base);
    expect(apiConversationSessionId("other", path, first)).not.toBe(base);
    expect(apiConversationSessionId("owner", "/api/x", first)).not.toBe(base);
  });
});
