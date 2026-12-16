import { Group } from "../ui/parts";
import { DashboardSquare } from "../../../../shared/ui/icons";
import { setLook, useLook } from "./look";

/** Your Mac → Interface: the original page or Vigil, for this device. */
export function LookRow() {
  const vigil = useLook() === "vigil";
  return (
    <Group>
      <label className="flex items-center gap-3 px-4 py-3.5">
        <DashboardSquare className="size-5 shrink-0 text-(--ink-2)" />
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-semibold text-(--ink)">
            Vigil interface
          </span>
          <span className="block text-[13px] text-(--ink-2)">
            A light dashboard design with a sidebar on iPad and tabs on the
            phone. Only this device changes.
          </span>
        </span>
        <input
          type="checkbox"
          role="switch"
          checked={vigil}
          onChange={(event) => setLook(event.target.checked ? "vigil" : "classic")}
          className="size-5 shrink-0 accent-(--accent)"
        />
      </label>
    </Group>
  );
}
