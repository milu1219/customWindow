import { Settings } from "lucide-react";
import { Reorder } from "framer-motion";
import { DEFAULT_TAB_ORDER, type TopTabId } from "../panelOrder";
import { useT } from "../i18n";

export { DEFAULT_TAB_ORDER, type TopTabId };

interface TopNavTabBarProps {
  activeTab: TopTabId;
  onSelectTab: (tab: TopTabId) => void;
  tabOrder: TopTabId[];
  onReorder: (newOrder: TopTabId[]) => void;
  onOpenSettings?: () => void;
}

export function TopNavTabBar({
  activeTab,
  onSelectTab,
  tabOrder,
  onReorder,
  onOpenSettings,
}: TopNavTabBarProps) {
  const t = useT();

  const getTabLabel = (id: TopTabId) => {
    switch (id) {
      case "Dashboard":
        return t("topTab.Dashboard");
      case "Media":
        return t("topTab.Media");
      case "Performance":
        return t("topTab.Performance");
      case "Workspaces":
        return t("topTab.Workspaces");
    }
  };

  return (
    <div className="top-nav-bar-container" onClick={(e) => e.stopPropagation()}>
      <div className="top-nav-main-row">
        <Reorder.Group
          axis="x"
          values={tabOrder}
          onReorder={onReorder}
          className="top-nav-tab-list"
        >
          {tabOrder.map((id) => {
            const isActive = activeTab === id;
            return (
              <Reorder.Item
                key={id}
                value={id}
                className={`top-nav-tab-item ${isActive ? "active" : ""}`}
                onClick={() => onSelectTab(id)}
              >
                <span className="top-nav-tab-text">{getTabLabel(id)}</span>
                {isActive && <span className="top-nav-active-pill" />}
              </Reorder.Item>
            );
          })}
        </Reorder.Group>

        <button
          type="button"
          className="top-nav-action-btn"
          onClick={onOpenSettings}
          title={t("cc.layout.settings")}
          aria-label={t("cc.layout.settings")}
        >
          <Settings size={14} strokeWidth={2} />
        </button>
      </div>
    </div>
  );
}
