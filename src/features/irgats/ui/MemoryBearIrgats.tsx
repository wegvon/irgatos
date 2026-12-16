import { useSyncExternalStore } from "react";
import {
  irgatLook,
  irgatsView,
  subscribeIrgats,
  updateIrgat,
} from "../model/irgat";
import { irgatMemoryBearOn, mainIrgatId } from "../model/mainIrgat";
import { SwitchRow } from "./irgatPanelParts";

/**
 * Which Irgats keep their own memory in MemoryBear. Each is its own end user
 * there, so their memories never mix; the team's is shared whatever is
 * chosen here.
 */
export function MemoryBearIrgats() {
  const irgats = useSyncExternalStore(subscribeIrgats, irgatsView);
  const mainId = mainIrgatId();
  if (!irgats.length) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="min-w-0">
        <h3 className="text-[13px] font-semibold text-content">Irgats</h3>
        <p className="mt-1 text-[12px] leading-relaxed text-content/45">
          Which Irgats keep their own memory. Turning one off stops new
          recalls and writes; memories already written stay on the server.
        </p>
      </div>
      <div className="divide-y divide-stroke overflow-hidden rounded-xl border border-stroke">
        {irgats.map((irgat) => {
          const on = irgatMemoryBearOn(irgat, mainId);
          return (
            <SwitchRow
              key={irgat.id}
              label={irgatLook(irgat).name}
              description={
                typeof irgat.memoryBear === "boolean"
                  ? "Your choice"
                  : on
                    ? "On by default: no projects, or the main assistant"
                    : "Off by default: works on projects"
              }
              on={on}
              onChange={(next) => {
                updateIrgat(irgat.id, (current) => ({
                  ...current,
                  memoryBear: next,
                }));
              }}
            />
          );
        })}
      </div>
    </div>
  );
}
