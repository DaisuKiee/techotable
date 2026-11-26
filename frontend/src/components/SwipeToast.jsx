import React, { useRef, useState } from 'react';
import { ToastBar, toast } from 'react-hot-toast';
import { X } from 'lucide-react';

/**
 * A toast that can be swiped away (left or right) and carries a close button.
 *
 * Uses react-hot-toast's ToastBar for enter/exit animation and height
 * reporting (so stacking still works), but makes the ToastBar box itself a
 * transparent pass-through — the visible pill is our inner div, which we can
 * translate as the user drags.
 */
const SWIPE_THRESHOLD = 70;

const SwipeToast = ({ t }) => {
  const [dx, setDx] = useState(0);
  const dxRef = useRef(0);          // live offset, read on release (state can lag)
  const dragging = useRef(false);
  const startX = useRef(0);

  const onPointerDown = (e) => {
    // Let the close button handle its own clicks.
    if (e.target.closest && e.target.closest('button[data-toast-close]')) return;
    dragging.current = true;
    startX.current = e.clientX;
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* not supported */ }
  };
  const onPointerMove = (e) => {
    if (!dragging.current) return;
    dxRef.current = e.clientX - startX.current;
    setDx(dxRef.current);
  };
  const onPointerUp = () => {
    if (!dragging.current) return;
    dragging.current = false;
    if (Math.abs(dxRef.current) > SWIPE_THRESHOLD) {
      toast.dismiss(t.id);
    } else {
      dxRef.current = 0;
      setDx(0);
    }
  };

  const fade = Math.min(Math.abs(dx) / 240, 0.75);

  return (
    <ToastBar toast={t} style={{ background: 'transparent', boxShadow: 'none', padding: 0, maxWidth: 'none' }}>
      {({ icon, message }) => (
        <div
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '10px 10px 10px 14px',
            borderRadius: 10,
            maxWidth: 380,
            background: t.style?.background || '#363636',
            color: t.style?.color || '#fff',
            boxShadow: '0 6px 20px rgba(0,0,0,0.25)',
            transform: `translateX(${dx}px)`,
            opacity: t.visible ? 1 - fade : 0,
            transition: dragging.current ? 'none' : 'transform 0.18s ease, opacity 0.18s ease',
            touchAction: 'pan-y',
            cursor: dragging.current ? 'grabbing' : 'grab',
            userSelect: 'none',
          }}
        >
          {icon}
          <div style={{ flex: 1, fontSize: 14, lineHeight: 1.35 }}>{message}</div>
          {t.type !== 'loading' && (
            <button
              type="button"
              data-toast-close
              onClick={() => toast.dismiss(t.id)}
              aria-label="Dismiss notification"
              style={{
                flexShrink: 0,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 22,
                height: 22,
                borderRadius: 6,
                color: 'inherit',
                opacity: 0.65,
                background: 'transparent',
                border: 'none',
                cursor: 'pointer',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.opacity = '1'; e.currentTarget.style.background = 'rgba(255,255,255,0.12)'; }}
              onMouseLeave={(e) => { e.currentTarget.style.opacity = '0.65'; e.currentTarget.style.background = 'transparent'; }}
            >
              <X size={15} />
            </button>
          )}
        </div>
      )}
    </ToastBar>
  );
};

export default SwipeToast;
