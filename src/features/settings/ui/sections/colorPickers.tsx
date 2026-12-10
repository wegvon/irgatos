import { useRef, useState } from "react";
import {
  ColorPickerPopover,
  ColorSwatchRow,
} from "../../../../shared/ui/ColorPickerPopover";
import { Popover } from "../../../../shared/ui/Popover";
import { useColorScheme } from "../../../../shared/hooks/useColorScheme";
import {
  ACCENT_COLOR_DEFAULT,
  THEME_PALETTE_LABELS,
  THEME_PALETTE_SWATCHES,
  THEME_PALETTES,
  type ThemePalette,
} from "../../model/appearance";

export const ACCENT_COLOR_PRESETS = [
  "#4da3f5",
  "#8b5cf6",
  "#ec4899",
  "#ef4444",
  "#f59e0b",
  "#10b981",
] as const;

export function PalettePicker({
  value,
  onChange,
}: {
  value: ThemePalette;
  onChange: (value: ThemePalette) => void;
}) {
  const scheme = useColorScheme();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const pick = (index: number) => {
    const count = THEME_PALETTES.length;
    const next = THEME_PALETTES[(index + count) % count];
    onChange(next);
    buttons.current[(index + count) % count]?.focus();
  };
  return (
    <div className="flex items-center gap-2">
      <span className="text-[12px] text-content/55">
        {THEME_PALETTE_LABELS[value]}
      </span>
      <div role="radiogroup" aria-label="Palette" className="flex gap-0.5">
        {THEME_PALETTES.map((palette, index) => {
          const swatch = THEME_PALETTE_SWATCHES[palette][scheme];
          const selected = palette === value;
          return (
            <button
              key={palette}
              ref={(button) => {
                buttons.current[index] = button;
              }}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={THEME_PALETTE_LABELS[palette]}
              title={THEME_PALETTE_LABELS[palette]}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(palette)}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                  event.preventDefault();
                  pick(index + 1);
                } else if (
                  event.key === "ArrowLeft" ||
                  event.key === "ArrowUp"
                ) {
                  event.preventDefault();
                  pick(index - 1);
                }
              }}
              className="grid size-6 place-items-center rounded-full"
            >
              <span
                className={`grid size-[18px] place-items-center rounded-full border border-content/15 ${
                  selected
                    ? "ring-2 ring-content/80 ring-offset-1 ring-offset-transparent"
                    : ""
                }`}
                style={{ background: swatch.background }}
              >
                <span
                  className="size-2 rounded-full"
                  style={{ background: swatch.accent }}
                />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function AccentColorPicker({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const colorIndex = value
    ? ACCENT_COLOR_PRESETS.indexOf(
        value as (typeof ACCENT_COLOR_PRESETS)[number],
      )
    : -1;
  const presetIndex = value == null ? 0 : colorIndex >= 0 ? colorIndex + 1 : -1;

  return (
    <div ref={root} className="w-48">
      <ColorSwatchRow
        colors={["var(--color-content)", ...ACCENT_COLOR_PRESETS]}
        labels={["Default", "Blue", "Violet", "Pink", "Red", "Orange", "Green"]}
        colorIndex={presetIndex >= 0 ? presetIndex : undefined}
        customColor={presetIndex < 0 ? (value ?? undefined) : undefined}
        customPickerOpen={open}
        onPickIndex={(index) => {
          setOpen(false);
          onChange(
            index === 0
              ? ACCENT_COLOR_DEFAULT
              : (ACCENT_COLOR_PRESETS[index - 1] ?? ACCENT_COLOR_PRESETS[0]),
          );
        }}
        onToggleCustom={() => setOpen((current) => !current)}
      />
      {open ? (
        <Popover
          anchor={root}
          side="bottom"
          align="end"
          width={248}
          onDismiss={() => setOpen(false)}
          className="px-2 pb-2"
        >
          <ColorPickerPopover
            value={value ?? ACCENT_COLOR_PRESETS[0]}
            onChange={onChange}
          />
        </Popover>
      ) : null}
    </div>
  );
}
