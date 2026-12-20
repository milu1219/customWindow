import { useCallback, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export interface WifiStatus {
  enabled: boolean;
  connected: boolean;
  ssid?: string | null;
}

export interface WifiNetwork {
  ssid: string;
  signal: number;
  secured: boolean;
  connected: boolean;
  known: boolean;
}

/** Derive consistent Wi-Fi flags across Overview and top-right StatusBar. */
export function getWifiUiState(wifiStatus?: WifiStatus | null) {
  const ssid = wifiStatus?.ssid?.trim() || "";
  const connected = (wifiStatus?.connected ?? false) || Boolean(ssid);
  const enabled = (wifiStatus?.enabled ?? false) || connected;
  return { ssid, connected, enabled };
}

/** Shared Wi-Fi scan and connect/disconnect/forget actions used by Overview and StatusBar. */
export function useWifiNetworks(onStatusSync?: () => Promise<unknown> | void) {
  const [networks, setNetworks] = useState<WifiNetwork[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busySsid, setBusySsid] = useState("");
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    setScanning(true);
    try {
      const list = await invoke<WifiNetwork[]>("wifi_scan");
      setNetworks(list);
      setError("");
    } catch (e) {
      setError(String(e));
      setNetworks((prev) => prev ?? []);
    } finally {
      setScanning(false);
    }
  }, []);

  const runAction = useCallback(
    async (label: string, action: () => Promise<unknown>) => {
      setBusySsid(label);
      setError("");
      try {
        await action();
      } catch (e) {
        setError(String(e));
      } finally {
        setBusySsid("");
        window.setTimeout(() => {
          void Promise.resolve(onStatusSync?.()).catch(() => {});
          void refresh();
        }, 1200);
      }
    },
    [onStatusSync, refresh]
  );

  const connectNetwork = useCallback(
    (ssid: string, password: string | null = null) =>
      runAction(ssid, () => invoke("wifi_connect", { ssid, password })),
    [runAction]
  );

  const disconnectWifi = useCallback(
    (ssid: string) => runAction(ssid, () => invoke("wifi_disconnect")),
    [runAction]
  );

  const forgetNetwork = useCallback(
    (ssid: string) => runAction(ssid, () => invoke("wifi_forget", { ssid })),
    [runAction]
  );

  const openWifiSettings = useCallback(() => {
    invoke("open_wifi_settings").catch(() => {});
  }, []);

  return {
    networks,
    scanning,
    busySsid,
    error,
    setError,
    refresh,
    connectNetwork,
    disconnectWifi,
    forgetNetwork,
    openWifiSettings,
  };
}
