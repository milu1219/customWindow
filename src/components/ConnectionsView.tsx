import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronLeft, Lock, X, Bluetooth, Check, Speaker } from "lucide-react";
import { useT } from "../i18n";
import { setVisibleInterval } from "../hooks/visibleInterval";
import { useWifiNetworks, type WifiNetwork } from "../hooks/useWifiControl";

interface BluetoothDeviceInfo {
  id: string;
  name: string;
  connected: boolean;
}

interface OutputDevice {
  id: string;
  name: string;
  is_default: boolean;
}

interface Props {
  kind: "wifi" | "bluetooth" | "audio";
  onBack: () => void;
  onOpenWindowsSettings: () => void;
  onWifiChanged?: () => Promise<unknown> | void;
  tip?: (text: string | undefined) => Record<string, unknown>;
}

const REFRESH_MS = 6000;

function SignalBars({ signal, connected }: { signal: number; connected?: boolean }) {
  const t = useT();
  const level = signal >= 75 ? 4 : signal >= 50 ? 3 : signal >= 25 ? 2 : 1;
  return (
    <span className={`cv-signal${connected ? " connected" : ""}`} aria-label={t("connections.signal", { percent: signal })}>
      {[1, 2, 3, 4].map((bar) => (
        <i key={bar} className={bar <= level ? "on" : ""} style={{ height: 3 + bar * 2.5 }} />
      ))}
    </span>
  );
}

export function ConnectionsView({ kind, onBack, onOpenWindowsSettings, onWifiChanged, tip = () => ({}) }: Props) {
  const {
    networks,
    busySsid: wifiBusySsid,
    error: wifiError,
    setError: setWifiError,
    refresh: refreshWifi,
    connectNetwork: connectWifiNetwork,
    disconnectWifi,
    forgetNetwork,
  } = useWifiNetworks(onWifiChanged);
  const [devices, setDevices] = useState<BluetoothDeviceInfo[] | null>(null);
  const [outputs, setOutputs] = useState<OutputDevice[] | null>(null);
  const [otherError, setOtherError] = useState("");
  const [otherBusy, setOtherBusy] = useState("");
  const [passwordFor, setPasswordFor] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const busy = kind === "wifi" ? wifiBusySsid : otherBusy;
  const error = kind === "wifi" ? wifiError : otherError;

  useEffect(() => {
    if (passwordFor === null) return;
    invoke("set_window_keyboard_focus", { enabled: true }).catch(() => {});
    return () => {
      invoke("set_window_keyboard_focus", { enabled: false }).catch(() => {});
    };
  }, [passwordFor]);

  const refresh = useCallback(async () => {
    if (kind === "wifi") {
      await refreshWifi();
      return;
    }
    try {
      if (kind === "audio") setOutputs(await invoke<OutputDevice[]>("get_audio_devices"));
      else setDevices(await invoke<BluetoothDeviceInfo[]>("bluetooth_devices"));
      setOtherError("");
    } catch (e) {
      setOtherError(String(e));
      if (kind === "audio") setOutputs((prev) => prev ?? []);
      else setDevices((prev) => prev ?? []);
    }
  }, [kind, refreshWifi]);

  useEffect(() => {
    void refresh();
    // Only poll for audio/bluetooth to save battery and avoid background scanning
    if (kind !== "wifi") {
      const timer = setVisibleInterval(() => void refresh(), REFRESH_MS);
      return () => clearInterval(timer);
    } else {
      const onFocus = () => void refresh();
      window.addEventListener("focus", onFocus);
      return () => window.removeEventListener("focus", onFocus);
    }
  }, [kind, refresh]);

  const t = useT();
  const run = async (label: string, action: () => Promise<unknown>) => {
    setOtherBusy(label);
    setOtherError("");
    try {
      await action();
    } catch (e) {
      setOtherError(String(e));
    } finally {
      setOtherBusy("");
      setTimeout(() => void refresh(), 1200);
    }
  };

  const joinNetwork = (network: WifiNetwork) => {
    if (network.connected) return;
    if (network.secured && !network.known) {
      setPasswordFor(network.ssid);
      setPassword("");
      setWifiError("");
      return;
    }
    void connectWifiNetwork(network.ssid, null);
  };

  const submitPassword = (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordFor || !password) return;
    const ssid = passwordFor;
    const key = password;
    setPasswordFor(null);
    setPassword("");
    void connectWifiNetwork(ssid, key);
  };

  const list = kind === "wifi" ? networks : kind === "audio" ? outputs : devices;
  const loading = list === null;
  const empty = list?.length === 0;
  const title = t(kind === "wifi" ? "connections.wifi.title" : kind === "audio" ? "connections.audio.title" : "connections.bluetooth.title");
  const emptyText = t(kind === "wifi" ? "connections.wifi.empty" : kind === "audio" ? "connections.audio.empty" : "connections.bluetooth.empty");

  return (
    <div className="cv-root" onClick={(e) => e.stopPropagation()}>
      <div className="cv-header">
        <button className="cv-back" onClick={onBack} aria-label={t("common.back")}>
          <ChevronLeft size={16} />
        </button>
        <span className="cv-title">{title}</span>
        <button className="cv-link" onClick={onOpenWindowsSettings}>{t("connections.windowsSettings")}</button>
      </div>

      <div className="cv-list">
        {loading && <div className="cv-hint">{kind === "wifi" ? t("connections.scanning") : t("connections.loading")}</div>}
        {!loading && empty && !error && <div className="cv-hint">{emptyText}</div>}

        {kind === "audio" && outputs?.map((o) => (
          <div
            key={o.id}
            className={`cv-row${o.is_default ? " connected" : ""}${busy === o.id ? " busy" : ""}`}
            onClick={() => { if (!o.is_default) void run(o.id, () => invoke("set_default_audio_device", { id: o.id })); }}
          >
            <Speaker size={13} className="cv-bt-icon" />
            <span className="cv-name">{o.name}</span>
            {o.is_default ? <Check size={14} /> : <span className="cv-status">{busy === o.id ? t("connections.switching") : ""}</span>}
          </div>
        ))}

        {kind === "wifi" && networks?.map((n) => (
          <div key={n.ssid}>
            <div
              className={`cv-row${n.connected ? " connected" : ""}${busy === n.ssid ? " busy" : ""}`}
              onClick={() => joinNetwork(n)}
            >
              <SignalBars signal={n.signal} connected={n.connected} />
              <span className="cv-name">{n.ssid}</span>
              {n.secured && <Lock size={11} className="cv-lock" />}
              <span className={`cv-status${n.connected ? " connected" : ""}`}>
                {busy === n.ssid ? t("connections.connecting") : n.connected ? t("connections.connected") : t("connections.saved")}
              </span>
              {n.connected && (
                <button className="cv-action" onClick={(e) => { e.stopPropagation(); void disconnectWifi(n.ssid); }}>
                  {t("connections.disconnect")}
                </button>
              )}
              {n.known && !n.connected && (
                <button
                  className="cv-icon-btn"
                  {...tip(t("connections.forget"))}
                  onClick={(e) => { e.stopPropagation(); void forgetNetwork(n.ssid); }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
            {passwordFor === n.ssid && (
              <form className="cv-password" onSubmit={submitPassword}>
                <input
                  type="password"
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t("connections.password")}
                  spellCheck={false}
                />
                <button type="submit" disabled={!password}>{t("connections.join")}</button>
              </form>
            )}
          </div>
        ))}

        {kind === "wifi" && (
          <div className="cv-row" onClick={onOpenWindowsSettings} style={{ opacity: 0.8, cursor: "pointer" }}>
            <span className="cv-name" style={{ fontSize: "11px" }}>+ {t("connections.windowsSettings")}</span>
          </div>
        )}

        {kind === "bluetooth" && devices?.map((d) => (
          <div key={d.id} className={`cv-row${d.connected ? " connected" : ""}`}>
            <Bluetooth size={13} className="cv-bt-icon" />
            <span className="cv-name">{d.name}</span>
            <span className="cv-status">{d.connected ? t("connections.connected") : t("connections.paired")}</span>
            {confirmRemove === d.id ? (
              <button
                className="cv-action danger"
                onClick={() => { setConfirmRemove(null); void run(d.id, () => invoke("bluetooth_unpair", { id: d.id })); }}
              >
                {t("connections.removeConfirm")}
              </button>
            ) : (
              <button className="cv-icon-btn" {...tip(t("connections.removeDevice"))} onClick={() => setConfirmRemove(d.id)}>
                <X size={12} />
              </button>
            )}
          </div>
        ))}
      </div>

      {error && (
        <div className="cv-error" style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
          <span>{error}</span>
          {kind === "wifi" && (
            <button
              className="cv-action"
              style={{ alignSelf: "flex-start", marginTop: "4px" }}
              onClick={onOpenWindowsSettings}
            >
              {t("connections.windowsSettings")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

