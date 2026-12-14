import { invoke } from "@tauri-apps/api/core";
import { forgetSessionEpoch } from "../../../integrations/harness/core/child";
import { forgetBrowserSession } from "../../browser/model/browserAgent";
import { forgetAgentContext } from "../../irgats/model/irgatFiles";
import { forgetDirectMessagesSession } from "../../irgats/model/irgatDirectMessages";
import { forgetIrgatRotation } from "../../irgats/model/irgatRotation";
import { removeIrgatSessionScope } from "../../irgats/model/irgatScope";
import { forgetOutsideActionsSession } from "../../irgats/model/outsideActions";
import { forgetMacToolsHint } from "../../macTools/model/macTools";
import { forgetMailHint, removeSessionMailAccess } from "../../mail/model/mail";
import { forgetSecretsHint } from "../../secrets/model/secrets";
import { forgetSemanticSearchHint } from "../../settings/model/semanticSearch";
import { forgetCodeGraphHint } from "../../code-graph/model/codeGraph";

/**
 * Everything the app keeps per session outside the session itself, dropped
 * once the session is deleted (a chat, an Irgat's chat, or an ephemeral habit
 * run, task wake-up or group seat). Without it each map grows with every
 * session ever run, which a 24/7 app never stops doing.
 */
export function releaseSessionState(sessionId: string): void {
  forgetBrowserSession(sessionId);
  forgetSecretsHint(sessionId);
  forgetMacToolsHint(sessionId);
  forgetSemanticSearchHint(sessionId);
  forgetCodeGraphHint(sessionId);
  forgetMailHint(sessionId);
  forgetOutsideActionsSession(sessionId);
  forgetDirectMessagesSession(sessionId);
  forgetAgentContext(sessionId);
  forgetIrgatRotation(sessionId);
  // Stored grants: a deleted chat's Irgat scope and mail access.
  void removeIrgatSessionScope(sessionId).catch(() => undefined);
  void removeSessionMailAccess(sessionId).catch(() => undefined);
  void invoke("control_release_session", { sessionId }).catch(() => undefined);
  void forgetSessionEpoch(sessionId).catch(() => undefined);
}
