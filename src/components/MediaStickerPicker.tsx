import { useState, useEffect, useRef, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Sparkles, ImagePlus, RotateCcw } from "lucide-react";

interface MediaStickerPickerProps {
  stickerPath: string;
  stickerRevision: number;
  onPickSticker: () => void;
  onResetSticker: () => void;
  variant: "dashboard" | "media";
}

function resolveStickerSrc(path: string, revision: number): string {
  if (!path) return "";
  if (path.startsWith("data:") || path.startsWith("blob:")) {
    return path;
  }
  const baseUrl = path.startsWith("http://") || path.startsWith("https://")
    ? path
    : convertFileSrc(path);
  const sep = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${sep}t=${revision || 1}`;
}

export function MediaStickerPicker({
  stickerPath,
  stickerRevision,
  onPickSticker,
  onResetSticker,
  variant,
}: MediaStickerPickerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [contextMenu, setContextMenu] = useState<{ left: number; bottom: number } | null>(null);
  const [imgFailed, setImgFailed] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(248);

  const stickerSrc = resolveStickerSrc(stickerPath, stickerRevision);
  const hasSticker = Boolean(stickerSrc) && !imgFailed;

  useEffect(() => {
    setImgFailed(false);
    setNaturalSize(null);
  }, [stickerPath, stickerRevision]);

  useEffect(() => {
    if (variant !== "dashboard") return;
    const el = containerRef.current;
    if (!el) return;
    const updateWidth = () => {
      if (el.clientWidth > 0) setMeasuredWidth(el.clientWidth);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [variant, hasSticker]);

  const computeFrameStyle = (): CSSProperties | undefined => {
    if (!hasSticker || !naturalSize || naturalSize.w <= 0 || naturalSize.h <= 0) {
      return undefined;
    }
    const ratio = naturalSize.w / naturalSize.h;
    if (variant === "media") {
      const maxW = 240;
      const maxH = 210;
      let width = maxW;
      let height = width / ratio;
      if (height > maxH) {
        height = maxH;
        width = height * ratio;
      }
      const clampedW = Math.max(88, Math.round(width));
      const clampedH = Math.max(96, Math.round(height));
      return {
        width: `${clampedW}px`,
        height: `${clampedH}px`,
        aspectRatio: `${naturalSize.w} / ${naturalSize.h}`,
        maxWidth: `${maxW}px`,
        maxHeight: `${maxH}px`,
      };
    }

    const refW = measuredWidth > 0 ? measuredWidth : 248;
    const clampedH = Math.max(72, Math.min(110, Math.round(refW / ratio)));
    return {
      height: `${clampedH}px`,
    };
  };

  const frameStyle = computeFrameStyle();

  useEffect(() => {
    if (!contextMenu) return;

    const handleClose = (ev: Event) => {
      if (menuRef.current && ev.target instanceof Node && menuRef.current.contains(ev.target)) {
        return;
      }
      setContextMenu(null);
    };

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setContextMenu(null);
    };

    const handleBlur = () => setContextMenu(null);

    window.addEventListener("pointerdown", handleClose, true);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", handleBlur);

    return () => {
      window.removeEventListener("pointerdown", handleClose, true);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleBlur);
    };
  }, [contextMenu]);

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();

    const rect = containerRef.current?.getBoundingClientRect();
    const menuWidth = 176;
    const anchorRight = rect ? rect.right : e.clientX;
    const anchorTop = rect ? rect.top : e.clientY;
    const left = Math.max(8, Math.min(anchorRight - menuWidth, window.innerWidth - menuWidth - 8));
    const bottom = Math.max(8, window.innerHeight - anchorTop + 6);

    setContextMenu({ left, bottom });
  };

  const containerClass =
    variant === "dashboard"
      ? `bento-media-sticker-frame ${hasSticker ? "has-sticker" : ""}`
      : `media-sticker-section ${hasSticker ? "has-sticker" : ""}`;

  return (
    <>
      <div
        ref={containerRef}
        className={containerClass}
        style={frameStyle}
        onClick={(e) => {
          e.stopPropagation();
          setContextMenu(null);
          onPickSticker();
        }}
        onContextMenu={handleContextMenu}
        title="Nhấn để chọn / đổi ảnh hoặc GIF (Chuột phải để tùy chọn)"
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            onPickSticker();
          }
        }}
      >
        {hasSticker ? (
          <>
            <img
              key={stickerSrc}
              src={stickerSrc}
              alt="Sticker / GIF"
              className={variant === "dashboard" ? "bento-media-sticker-img" : "media-sticker-img"}
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              onError={() => setImgFailed(true)}
            />
            <div className="media-sticker-hover-overlay">
              <span>Đổi ảnh / GIF</span>
            </div>
          </>
        ) : variant === "dashboard" ? (
          <div className="bento-media-sticker-cat">
            <Sparkles size={14} className="sticker-sparkle" />
            <span className="sticker-tag">Sticker / GIF</span>
          </div>
        ) : (
          <div className="media-sticker-placeholder">
            <Sparkles size={20} className="sticker-icon" />
            <span className="sticker-label">Sticker / GIF</span>
            <span className="sticker-sublabel">Nhấn để thêm</span>
          </div>
        )}
      </div>

      {contextMenu &&
        createPortal(
          <div
            ref={menuRef}
            className="sticker-context-menu"
            style={{ left: `${contextMenu.left}px`, bottom: `${contextMenu.bottom}px` }}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            <button
              type="button"
              className="sticker-context-item"
              onClick={() => {
                setContextMenu(null);
                onPickSticker();
              }}
            >
              <ImagePlus size={13} />
              <span>Đổi ảnh / GIF</span>
            </button>
            <button
              type="button"
              className="sticker-context-item danger"
              onClick={() => {
                setContextMenu(null);
                onResetSticker();
              }}
            >
              <RotateCcw size={13} />
              <span>Xóa ảnh về mặc định</span>
            </button>
          </div>,
          document.body
        )}
    </>
  );
}
