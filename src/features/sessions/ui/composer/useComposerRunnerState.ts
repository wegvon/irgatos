import { useEffect, useState } from "react";
import {
  COMPOSER_RUNNER_CHANGE_EVENT,
  loadComposerRunner,
} from "../../../settings/model/settings";

/** Whether the composer runner is turned on, and whether it is showing now. */
export function useComposerRunnerState(busy: boolean) {
  const [runnerEnabled, setRunnerEnabled] = useState(loadComposerRunner);
  const [runnerLive, setRunnerLive] = useState(
    () => busy && loadComposerRunner(),
  );

  useEffect(() => {
    const refresh = () => setRunnerEnabled(loadComposerRunner());
    window.addEventListener(COMPOSER_RUNNER_CHANGE_EVENT, refresh);
    return () =>
      window.removeEventListener(COMPOSER_RUNNER_CHANGE_EVENT, refresh);
  }, []);

  useEffect(() => {
    if (!runnerEnabled) {
      setRunnerLive(false);
      return;
    }
    if (busy) setRunnerLive(true);
  }, [busy, runnerEnabled]);

  return { runnerEnabled, runnerLive, setRunnerLive };
}
