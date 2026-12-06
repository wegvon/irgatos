import { describe, expect, it } from "vitest";

import {
  registerRemoteSessionActions,
  submitWhenRemoteReady,
} from "./remoteSessionActions";

const actions = (submit: () => boolean) => ({
  buildPlan: () => {},
  submit,
  saveDraft: () => false,
  stop: () => {},
  compact: () => false,
  approve: () => {},
  answer: () => {},
});

function clock() {
  let at = 0;
  return {
    now: () => at,
    sleep: async (ms: number) => {
      at += ms;
    },
  };
}

describe("submitWhenRemoteReady", () => {
  it("waits for the pane to mount and accept the turn", async () => {
    const time = clock();
    let offers = 0;
    let unregister = () => {};
    const result = submitWhenRemoteReady(
      "shell-1",
      (pane) => pane.submit("hi", []),
      {
        ...time,
        sleep: async (ms) => {
          await time.sleep(ms);
          // Mounts after the first wait; ready only on the third offer.
          if (time.now() === 400)
            unregister = registerRemoteSessionActions(
              "shell-1",
              actions(() => ++offers >= 3),
            );
        },
      },
    );
    expect(await result).toBe(true);
    expect(offers).toBe(3);
    unregister();
  });

  it("gives up when the pane never takes it", async () => {
    const unregister = registerRemoteSessionActions("shell-2", actions(() => false));
    expect(
      await submitWhenRemoteReady("shell-2", (pane) => pane.submit("hi", []), {
        ...clock(),
        timeoutMs: 2_000,
      }),
    ).toBe(false);
    unregister();
  });
});
