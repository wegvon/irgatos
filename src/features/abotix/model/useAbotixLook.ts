import { useSyncExternalStore } from "react";
import { interfaceStyleIsAbotix, subscribeInterfaceStyle } from "../../settings/model/appearance";

/** Whether the Abotix look is on, live as the user switches looks. */
export function useAbotixLook(): boolean {
  return useSyncExternalStore(subscribeInterfaceStyle, interfaceStyleIsAbotix, () => false);
}
