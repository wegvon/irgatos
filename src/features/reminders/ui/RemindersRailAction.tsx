import { CompactRailAction } from "../../../app/shell/CompactRailAction";
import { Bell } from "../../../shared/ui/icons";
import {
  isDocked,
  openInDock,
  undockSurfaceNow,
  useDockLayout,
} from "../../workspace/model/surfaceDock";

/** Reminders opens as a panel beside the work; a second click closes it. */
export function RemindersRailAction() {
  const active = isDocked(useDockLayout(), "reminders");
  return (
    <CompactRailAction
      label="Reminders"
      dockKind="reminders"
      icon={Bell}
      active={active}
      onClick={() =>
        active ? undockSurfaceNow("reminders") : openInDock("reminders")
      }
    />
  );
}
