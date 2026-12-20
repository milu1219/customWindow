import { invoke } from "@tauri-apps/api/core";
import { LayoutGrid, Sparkles, Sliders, Palette, Maximize, Minimize2, Play } from "lucide-react";
import { SettingRow } from "./SettingRow";
import { SettingSection } from "./SettingSection";
import { Dropdown } from "./Dropdown";
import { useT } from "../i18n";

interface TilingTabProps {
  wmEnabled: boolean;
  toggleWmEnabled: () => void;
  wmGlowEnabled: boolean;
  toggleWmGlowEnabled: () => void;
  wmGlowThickness: number;
  handleWmGlowThicknessChange: (val: number) => void;
  wmGlowIntensity: number;
  handleWmGlowIntensityChange: (val: number) => void;
  wmGlowColorMode: string;
  handleWmGlowColorModeChange: (val: string) => void;
  wmGlowColor: string;
  handleWmGlowColorChange: (val: string) => void;
  wmTilingEnabled: boolean;
  toggleWmTilingEnabled: () => void;
  wmInnerGap: number;
  handleWmInnerGapChange: (val: number) => void;
  wmOuterMargin: number;
  handleWmOuterMarginChange: (val: number) => void;
}

export function TilingTab({
  wmEnabled,
  toggleWmEnabled,
  wmGlowEnabled,
  toggleWmGlowEnabled,
  wmGlowThickness,
  handleWmGlowThicknessChange,
  wmGlowIntensity,
  handleWmGlowIntensityChange,
  wmGlowColorMode,
  handleWmGlowColorModeChange,
  wmGlowColor,
  handleWmGlowColorChange,
  wmTilingEnabled,
  toggleWmTilingEnabled,
  wmInnerGap,
  handleWmInnerGapChange,
  wmOuterMargin,
  handleWmOuterMarginChange,
}: TilingTabProps) {
  const t = useT();

  return (
    <>
      <SettingSection id="tiling-master" title={t("tiling.master.group")} defaultOpen>
        <SettingRow
          icon={LayoutGrid}
          label={t("tiling.enable")}
          desc={t("tiling.enable.desc")}
        >
          <label className="toggle-switch">
            <input type="checkbox" checked={wmEnabled} onChange={toggleWmEnabled} />
            <span className="slider"></span>
          </label>
        </SettingRow>
      </SettingSection>

      <SettingSection id="tiling-glow" title={t("tiling.glow.group")} defaultOpen>
        <SettingRow
          icon={Sparkles}
          label={t("tiling.glow.enable")}
          desc={t("tiling.glow.enable.desc")}
        >
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={wmGlowEnabled}
              disabled={!wmEnabled}
              onChange={toggleWmGlowEnabled}
            />
            <span className="slider"></span>
          </label>
        </SettingRow>

        <SettingRow
          icon={Sliders}
          label={t("tiling.glow.thickness")}
          desc={`${wmGlowThickness} px`}
        >
          <input
            type="range"
            className="custom-slider"
            min="1"
            max="4"
            step="0.5"
            value={wmGlowThickness}
            disabled={!wmEnabled || !wmGlowEnabled}
            onChange={(e) => handleWmGlowThicknessChange(parseFloat(e.target.value))}
          />
        </SettingRow>

        <SettingRow
          icon={Sparkles}
          label={t("tiling.glow.intensity")}
          desc={`${Math.round(wmGlowIntensity)}%`}
        >
          <input
            type="range"
            className="custom-slider"
            min="10"
            max="100"
            step="5"
            value={wmGlowIntensity}
            disabled={!wmEnabled || !wmGlowEnabled}
            onChange={(e) => handleWmGlowIntensityChange(parseFloat(e.target.value))}
          />
        </SettingRow>

        <SettingRow
          icon={Palette}
          label={t("tiling.glow.colorMode")}
          desc={t("tiling.glow.colorMode.desc")}
        >
          <Dropdown
            value={wmGlowColorMode}
            onChange={handleWmGlowColorModeChange}
            options={[
              { value: "accent", label: t("tiling.glow.colorMode.accent") },
              { value: "custom", label: t("tiling.glow.colorMode.custom") },
            ]}
          />
        </SettingRow>

        {wmGlowColorMode === "custom" && (
          <SettingRow
            icon={Palette}
            label={t("tiling.glow.customColor")}
            desc={wmGlowColor.toUpperCase()}
          >
            <input
              type="color"
              className="color-picker"
              value={wmGlowColor}
              disabled={!wmEnabled || !wmGlowEnabled}
              onChange={(e) => handleWmGlowColorChange(e.target.value)}
            />
          </SettingRow>
        )}
      </SettingSection>

      <SettingSection id="tiling-layout" title={t("tiling.layout.group")} defaultOpen>
        <SettingRow
          icon={LayoutGrid}
          label={t("tiling.autoTile")}
          desc={t("tiling.autoTile.desc")}
        >
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={wmTilingEnabled}
              disabled={!wmEnabled}
              onChange={toggleWmTilingEnabled}
            />
            <span className="slider"></span>
          </label>
        </SettingRow>

        <SettingRow
          icon={Minimize2}
          label={t("tiling.innerGap")}
          desc={`${wmInnerGap} px`}
        >
          <input
            type="range"
            className="custom-slider"
            min="4"
            max="24"
            step="2"
            value={wmInnerGap}
            disabled={!wmEnabled || !wmTilingEnabled}
            onChange={(e) => handleWmInnerGapChange(parseInt(e.target.value, 10))}
          />
        </SettingRow>

        <SettingRow
          icon={Maximize}
          label={t("tiling.outerMargin")}
          desc={`${wmOuterMargin} px`}
        >
          <input
            type="range"
            className="custom-slider"
            min="4"
            max="24"
            step="2"
            value={wmOuterMargin}
            disabled={!wmEnabled || !wmTilingEnabled}
            onChange={(e) => handleWmOuterMarginChange(parseInt(e.target.value, 10))}
          />
        </SettingRow>

        <SettingRow
          icon={Play}
          label={t("tiling.arrangeNow")}
          desc={t("tiling.arrangeNow.desc")}
          action
        >
          <button
            type="button"
            className="setting-action-btn"
            disabled={!wmEnabled || !wmTilingEnabled}
            onClick={() => invoke("trigger_tile_now").catch(() => {})}
          >
            {t("tiling.arrangeNow.btn")}
          </button>
        </SettingRow>
      </SettingSection>
    </>
  );
}
