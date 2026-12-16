import type { WebProject } from "../../model/protocol";
import { ProjectMascot } from "../../../projects/ui/ProjectMascot";
import { tabGroupColor } from "../../../workspace/model/tabGroups";

/**
 * A project's own pixel mascot on a tile of its color, as on the Mac's
 * sidebar, so projects tell apart at a glance. An older Mac sends no look:
 * the name then picks one, as the Mac would.
 */
export function ProjectIcon({
  project,
  size = "size-8",
}: {
  project: Pick<WebProject, "label" | "look">;
  size?: string;
}) {
  const color = project.look?.color ?? tabGroupColor(project.label);
  return (
    <span
      aria-hidden
      className={`${size} grid shrink-0 place-items-center rounded-[9px]`}
      style={{
        background: `color-mix(in srgb, ${color} 16%, transparent)`,
        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 30%, transparent)`,
      }}
    >
      <ProjectMascot
        project={project.label}
        name={project.look?.mascot}
        color={color}
        className="size-[58%]"
      />
    </span>
  );
}
