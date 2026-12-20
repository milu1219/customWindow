import { useState, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ImagePlus, RefreshCw, Trash2 } from "lucide-react";
import { useT } from "../i18n";

const STORAGE_KEY = "nectar-custom-image-path";

export function CustomImageSlot() {
  const t = useT();
  const [imagePath, setImagePath] = useState<string>(() => localStorage.getItem(STORAGE_KEY) || "");
  const [imageSrc, setImageSrc] = useState<string>("");
  const [isDragOver, setIsDragOver] = useState(false);
  const [showContextMenu, setShowContextMenu] = useState(false);
  const [contextPos, setContextPos] = useState({ x: 0, y: 0 });
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Sync with stored path on mount / change
  useEffect(() => {
    if (!imagePath) {
      setImageSrc("");
      return;
    }
    // If it's already a data URL or blob URL, use it directly
    if (imagePath.startsWith("data:") || imagePath.startsWith("blob:") || imagePath.startsWith("http")) {
      setImageSrc(imagePath);
    } else {
      // It's a local file path
      try {
        const url = convertFileSrc(imagePath);
        setImageSrc(url);
      } catch {
        setImageSrc(imagePath);
      }
    }
  }, [imagePath]);

  const savePath = (path: string) => {
    setImagePath(path);
    try {
      localStorage.setItem(STORAGE_KEY, path);
      invoke("save_setting", { key: STORAGE_KEY, value: path }).catch(() => {});
    } catch {}
  };

  const handlePickFile = async () => {
    try {
      const selected = await openDialog({
        multiple: false,
        filters: [
          {
            name: "Images",
            extensions: ["png", "jpg", "jpeg", "webp", "gif"],
          },
        ],
      });
      if (selected && typeof selected === "string") {
        savePath(selected);
      }
    } catch {
      // Fallback to HTML input
      fileInputRef.current?.click();
    }
  };

  const handleHtmlInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      const dataUrl = event.target?.result as string;
      if (dataUrl) savePath(dataUrl);
    };
    reader.readAsDataURL(file);
    e.target.value = "";
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);

    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;
    const file = files[0];
    if (!file.type.startsWith("image/")) return;

    // Check if path is available on the File object (Tauri / desktop webview)
    const rawPath = (file as unknown as { path?: string }).path;
    if (rawPath) {
      savePath(rawPath);
    } else {
      const reader = new FileReader();
      reader.onload = (event) => {
        const dataUrl = event.target?.result as string;
        if (dataUrl) savePath(dataUrl);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    if (!imageSrc) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    setContextPos({
      x: Math.min(e.clientX - rect.left, rect.width - 120),
      y: Math.min(e.clientY - rect.top, rect.height - 70),
    });
    setShowContextMenu(true);
  };

  const handleRemoveImage = (e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
      e.preventDefault();
    }
    savePath("");
    setShowContextMenu(false);
  };

  return (
    <div
      className={`custom-image-card ${isDragOver ? "drag-over" : ""} ${imageSrc ? "has-image" : "empty"}`}
      onClick={handlePickFile}
      onContextMenu={handleContextMenu}
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(false);
      }}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png, image/jpeg, image/jpg, image/webp, image/gif"
        style={{ display: "none" }}
        onChange={handleHtmlInputChange}
      />

      {imageSrc ? (
        <>
          <img
            src={imageSrc}
            alt="Custom slot"
            className="custom-image-img"
            onError={() => setImageSrc("")}
          />
          <div className="custom-image-overlay">
            <button
              className="custom-image-btn"
              title={t("common.edit") || "Đổi ảnh"}
              onClick={(e) => {
                e.stopPropagation();
                handlePickFile();
              }}
            >
              <RefreshCw size={12} />
            </button>
            <button
              className="custom-image-btn danger"
              title={t("common.delete") || "Gỡ ảnh"}
              onClick={handleRemoveImage}
            >
              <Trash2 size={12} />
            </button>
          </div>

          {showContextMenu && (
            <div
              className="custom-image-context-menu"
              style={{ left: contextPos.x, top: contextPos.y }}
              onClick={(e) => e.stopPropagation()}
              onMouseLeave={() => setShowContextMenu(false)}
            >
              <button
                className="context-menu-item"
                onClick={() => {
                  setShowContextMenu(false);
                  handlePickFile();
                }}
              >
                <RefreshCw size={11} />
                <span>Đổi ảnh</span>
              </button>
              <button
                className="context-menu-item danger"
                onClick={() => handleRemoveImage()}
              >
                <Trash2 size={11} />
                <span>Gỡ ảnh về mặc định</span>
              </button>
            </div>
          )}
        </>
      ) : (
        <div className="custom-image-placeholder">
          <div className="placeholder-icon-wrap">
            <ImagePlus size={16} strokeWidth={2} />
          </div>
          <span className="placeholder-primary-text">+ Nhấn để chọn ảnh</span>
          <span className="placeholder-secondary-text">hoặc kéo thả vào đây</span>
        </div>
      )}
    </div>
  );
}
